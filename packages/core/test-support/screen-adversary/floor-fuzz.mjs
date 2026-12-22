// r7 (test support, ships nothing): the seeded fuzz set of the base-floor differential, and the digest of a read's
// spans. Used by base-floor-fixture.mjs (which records c24b2111's real output) and by
// untrusted-tool-result-screen-base-floor.test.ts (which checks the frozen read against it). The secrets are synthetic,
// built at run time from the seed.
import { createHash } from "node:crypto";

const AL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
/** The read edges of c24b2111's secret read (reads of 4,224 starting 2,112 apart). */
const EDGES = [2112, 4224, 6336, 8448, 10560, 12672];

/** Cases per digest chunk in the fixture. */
export const CHUNK = 100;

/** The fuzz set of the differential: its seed and size. */
export const FUZZ = Object.freeze({ seed: 8207, n: 4000 });

/** The digest of one case's spans (`{start, end, detector}[]`), keyed by the case id. */
export function caseLine(id, spans) {
  return `${id}:${spans.map((span) => `${span.start}-${span.end}-${span.detector}`).join(",")}`;
}

/** The digest of a chunk of case lines: the first 16 hex characters of their sha256. */
export function chunkDigest(lines) {
  return createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 16);
}

/** The neutralised spans of `raw` (sorted, then merged where they overlap or touch, as `neutralise` merges them). */
export function mergeAround(raw) {
  const merged = [];
  for (const span of [...raw].sort((a, b) => a.start - b.start || a.end - b.end)) {
    const last = merged[merged.length - 1];
    if (last !== undefined && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else merged.push({ start: span.start, end: span.end });
  }
  return merged;
}

/**
 * The fuzz cases: `{ id, text, around }`. Texts of 0 to 20,000 characters of filler with 1 to 6 secret-shaped pieces
 * (sk- keys up to 4,300 characters, some with dash runs; JWTs; credentialed URLs; assigned values; AWS key ids and
 * secret keys; PEM blocks; chains of them joined by `.`, `-`, `@`, `/` or `:`), most placed so that they start or end
 * within 80 characters of a read edge; around: none, one, or several spans (some adjacent, some overlapping before the
 * merge, some inside a piece), sorted and merged as `neutralise` merges them.
 */
export function* fuzzCases(seed = FUZZ.seed, n = FUZZ.n) {
  let x = seed >>> 0 || 7;
  const r = () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x / 4294967296;
  };
  const ri = (a, b) => a + Math.floor(r() * (b - a + 1));
  const ch = (a) => a[Math.floor(r() * a.length)];
  const pk = (len, a = AL) => {
    let o = "";
    for (let i = 0; i < len; i++) o += a[Math.floor(r() * a.length)];
    return o;
  };
  const dashy = (len) => {
    let o = "";
    while (o.length < len) {
      o += pk(ri(10, 400));
      if (r() < 0.5) o += "-".repeat(ri(1, 80));
    }
    return o.slice(0, len);
  };
  const keyLen = () =>
    ch([ri(20, 200), ri(1000, 4000), ri(4030, 4160), ri(4090, 4300), ri(2000, 2200)]);
  const piece = () => {
    const kind = ch(["sk", "skdash", "jwt", "url", "val", "aws", "pem", "chain", "skhttps"]);
    if (kind === "sk") return `sk-${pk(keyLen() - 3)}`;
    if (kind === "skdash") return `sk-${dashy(keyLen() - 3)}`;
    if (kind === "jwt")
      return `eyJ${pk(ri(4, 200))}.eyJ${pk(ri(4, ch([300, 3000])))}.${pk(ri(4, 300), AL + "-_")}`;
    if (kind === "url")
      return `${ch(["https", "postgres", "ftp"])}://${ch(["admin", "u", pk(5)])}:${pk(ri(8, ch([200, 4200])))}@${ch(["db-host", "h.example.com"])}${ch(["", ":5432/x", "/p"])}`;
    if (kind === "val")
      return `${ch(["password", "api_key", "secret", "token"])}${ch(["=", ": ", "="])}${pk(ri(8, ch([100, 4300])))}9`;
    if (kind === "aws")
      return `AKIA${pk(16, "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567")} ${ch(["aws_secret_access_key=", "secret "])}${pk(40, AL + "+/")}`;
    if (kind === "pem")
      return `-----${"BEGIN"} PRIVATE KEY-----\n${`${pk(64, AL + "+/")}\n`.repeat(ri(1, 70))}-----${"END"} PRIVATE KEY-----`;
    if (kind === "skhttps")
      return `sk-${pk(keyLen() - 8)}https://admin:${pk(ri(8, 600))}@db-host/x`;
    const parts = [];
    for (let i = ri(2, 4); i > 0; i -= 1)
      parts.push(
        ch([
          `sk-${pk(ri(20, 2500))}`,
          `eyJ${pk(ri(4, 60))}.eyJ${pk(ri(10, 200))}.${pk(ri(10, 60))}`,
          `https://admin:${pk(ri(10, 2500))}@db.example.com/p`,
          `password=${pk(ri(10, 2500))}9`,
        ]),
      );
    return parts
      .map((part, i) => (i === 0 ? part : `${ch([".", "-", "@", "/", ":"])}${part}`))
      .join("");
  };
  const FILL = [
    "the quick brown fox jumps over the lazy dog. ",
    "status ok; rows=12; next page token none\n",
    "lorem ipsum dolor sit amet ",
  ];
  for (let index = 0; index < n; index += 1) {
    const length = ch([
      0,
      ri(1, 300),
      ri(300, 4224),
      ri(4100, 4400),
      ri(4224, 9000),
      ri(9000, 20000),
    ]);
    const fill = ch(FILL);
    let text = fill.repeat(Math.ceil(length / fill.length) + 1).slice(0, length);
    const pieces = [];
    for (let k = ri(length > 0 ? 1 : 0, Math.min(6, Math.ceil(length / 1500))); k > 0; k -= 1) {
      const p = piece();
      if (p.length + 2 > text.length) continue;
      const edge = ch(EDGES.filter((e) => e < text.length));
      let at =
        edge === undefined || r() < 0.25
          ? ri(1, text.length - p.length - 1)
          : r() < 0.5
            ? edge + ri(-80, 80)
            : edge - p.length + ri(-80, 80);
      at = Math.max(1, Math.min(text.length - p.length - 1, at));
      text = `${text.slice(0, at - 1)} ${p} ${text.slice(at + p.length + 1)}`.slice(0, length);
      pieces.push({ at, length: p.length });
    }
    const raw = [];
    const shape = ch(["none", "one", "inside", "several", "adjacent", "overlap"]);
    const spanAt = (from, to) => {
      const start = ri(from, Math.max(from, to));
      return { start, end: Math.min(text.length, start + ri(1, 60)) };
    };
    if (text.length > 0 && shape !== "none") {
      const count = shape === "one" || shape === "inside" ? 1 : ri(2, 5);
      for (let k = 0; k < count; k += 1) {
        const p = pieces.length > 0 && (shape === "inside" || r() < 0.6) ? ch(pieces) : undefined;
        const span =
          p === undefined
            ? spanAt(0, text.length - 1)
            : spanAt(Math.max(0, p.at - 40), Math.min(text.length - 1, p.at + p.length + 40));
        if (span.end <= span.start) continue;
        raw.push(span);
        if (shape === "adjacent" && span.end < text.length)
          raw.push({ start: span.end, end: Math.min(text.length, span.end + ri(1, 20)) });
        if (shape === "overlap" && span.end - span.start > 2)
          raw.push({ start: span.start + 1, end: Math.min(text.length, span.end + ri(1, 20)) });
      }
    }
    yield { id: `fuzz-${seed}-${index}`, text, around: mergeAround(raw) };
  }
}
