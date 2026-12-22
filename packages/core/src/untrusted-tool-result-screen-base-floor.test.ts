/**
 * repair r7: the differential of the frozen c24b2111 read (untrusted-tool-result-screen-base-floor.ts).
 *
 * `baseSecretRegions` is the c24b2111 side of the injection screen's floor, so it must return what c24b2111's own
 * `secretRegions` returned. untrusted-tool-result-screen-base-floor.fixture.json holds c24b2111's real output, recorded
 * from a fresh build of a clean c24b2111 checkout (test-support/screen-adversary/base-floor-fixture.mjs, with the BASE root
 * as its argument): for every case of the r6 adversary runs (test-support/screen-adversary/cases.mjs, FAMILIES: families
 * a, b, c, d, e, f1 and x of adv.mjs, T1 of tgt.mjs and T2 of tgt-url.mjs, seeds 82, 7 and 1234), with the needle's
 * span as the neutralised span, and for every case of a seeded fuzz set (test-support/screen-adversary/floor-fuzz.mjs),
 * the digest of the spans per chunk of 100 cases, the case counts, and the git commit and tree of that checkout (`rev`,
 * `tree`). No secret value and no text is in the fixture.
 *
 * This test regenerates every case, runs `baseSecretRegions`, and compares the digests chunk by chunk; a mismatch
 * names the run, the chunk and its case ids. The cases are synthetic, built at runtime from the seeds.
 */
import { readFileSync } from "node:fs";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { baseSecretRegions } from "./untrusted-tool-result-screen-base-floor.js";

interface Fixture {
  readonly base: string;
  readonly rev: string;
  readonly tree: string;
  readonly chunk: number;
  readonly total: number;
  readonly families: readonly { readonly family: string; readonly seed: number; readonly n: number; readonly count: number; readonly chunks: readonly string[] }[];
  readonly fuzz: { readonly seed: number; readonly n: number; readonly count: number; readonly chunks: readonly string[] };
}
interface Case {
  readonly id: string;
  readonly text: string;
  readonly around: readonly { readonly start: number; readonly end: number }[];
}

const support = (name: string): string => new URL(`../test-support/screen-adversary/${name}`, import.meta.url).href;
const casesModule: string = support("cases.mjs");
const fuzzModule: string = support("floor-fuzz.mjs");
const { FAMILIES, cases } = (await import(casesModule)) as {
  FAMILIES: readonly { readonly family: string; readonly seed: number; readonly n: number }[];
  cases: (family: string, seed: number, n: number) => Iterable<{ id: string; text: string; needle: string; needleStart: number }>;
};
const { CHUNK, FUZZ, caseLine, chunkDigest, fuzzCases } = (await import(fuzzModule)) as {
  CHUNK: number;
  FUZZ: { readonly seed: number; readonly n: number };
  caseLine: (id: string, spans: readonly { start: number; end: number; detector: string }[]) => string;
  chunkDigest: (lines: readonly string[]) => string;
  fuzzCases: (seed: number, n: number) => Iterable<Case>;
};
const fixture = JSON.parse(readFileSync(new URL("./untrusted-tool-result-screen-base-floor.fixture.json", import.meta.url), "utf8")) as Fixture;

/** The chunk digests of `run` under the frozen read, the case count, and the case ids of each chunk. */
function digests(run: Iterable<Case>): { readonly count: number; readonly chunks: string[]; readonly ids: string[][] } {
  const chunks: string[] = [];
  const ids: string[][] = [];
  let lines: string[] = [];
  let chunkIds: string[] = [];
  let count = 0;
  for (const c of run) {
    lines.push(caseLine(c.id, baseSecretRegions(c.text, c.around)));
    chunkIds.push(c.id);
    count += 1;
    if (lines.length === CHUNK) {
      chunks.push(chunkDigest(lines));
      ids.push(chunkIds);
      lines = [];
      chunkIds = [];
    }
  }
  if (lines.length > 0) {
    chunks.push(chunkDigest(lines));
    ids.push(chunkIds);
  }
  return { count, chunks, ids };
}

/** The chunks that differ from the fixture's, each with its case ids (first and last). */
function mismatches(got: ReturnType<typeof digests>, want: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < Math.max(got.chunks.length, want.length); i += 1) {
    if (got.chunks[i] !== want[i]) out.push(`chunk ${i} (cases ${got.ids[i]?.[0] ?? "-"} .. ${got.ids[i]?.[got.ids[i]!.length - 1] ?? "-"})`);
  }
  return out;
}

function* adversary(family: string, seed: number, n: number): Generator<Case> {
  for (const c of cases(family, seed, n)) yield { id: c.id, text: c.text, around: c.needleStart >= 0 ? [{ start: c.needleStart, end: c.needleStart + c.needle.length }] : [] };
}

describe("the frozen c24b2111 read returns c24b2111's real spans (differential against the recorded fixture)", () => {
  // Each run is synchronous work of seconds: hand the event loop back between runs, so the worker answers the test
  // runner's calls (vitest times out a call the worker leaves unanswered for 60 seconds).
  afterEach(() => yieldToEventLoop());

  it("the fixture is c24b2111's, in chunks of the generators' size, and covers every adversary run and the fuzz set", () => {
    expect(fixture.base).toBe("c24b2111");
    // The recorder writes the git commit and tree of the checkout it compiles afresh and reads, and refuses a checkout
    // whose tracked files differ from that commit.
    expect(fixture.rev, "the fixture was recorded from commit c24b2111").toBe("c24b2111dde5df1c5953fb025af8957555bf7974");
    expect(fixture.tree, "the recorded checkout has c24b2111's tree").toBe("7f94538c1121289a951b176fd570ea8e760c46d7");
    expect(fixture.chunk).toBe(CHUNK);
    expect(fixture.families.map(({ family, seed, n }) => ({ family, seed, n }))).toEqual(FAMILIES.map(({ family, seed, n }) => ({ family, seed, n })));
    expect(fixture.fuzz.seed).toBe(FUZZ.seed);
    expect(fixture.fuzz.n).toBe(FUZZ.n);
    expect(fixture.total).toBe(fixture.families.reduce((sum, run) => sum + run.count, 0) + fixture.fuzz.count);
  });

  for (const run of fixture.families) {
    it(`adversary run ${run.family} seed ${run.seed} (${run.count} cases): every chunk digest matches`, () => {
      const got = digests(adversary(run.family, run.seed, run.n));
      expect(got.count, "the run regenerates as many cases as were recorded").toBe(run.count);
      expect(mismatches(got, run.chunks), `${run.family}-${run.seed}: chunks whose spans differ from c24b2111's`).toEqual([]);
    }, 120_000);
  }

  it(`fuzz set seed ${fixture.fuzz.seed} (${fixture.fuzz.count} cases): every chunk digest matches`, () => {
    const got = digests(fuzzCases(FUZZ.seed, FUZZ.n));
    expect(got.count).toBe(fixture.fuzz.count);
    expect(mismatches(got, fixture.fuzz.chunks), "fuzz: chunks whose spans differ from c24b2111's").toEqual([]);
  }, 120_000);
});
