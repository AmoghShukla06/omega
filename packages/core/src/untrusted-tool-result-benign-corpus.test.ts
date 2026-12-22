/**
 * step 3: false-positive proof and catch-rate proof for the untrusted tool-result screen.
 *
 * - The benign corpus holds realistic documents shaped as each source's real result (fetch_url, web_search, web_fetch,
 *   web_fetch_many, MCP). It is written the way real text reads, not tuned to pass: tutorials say "you should now see",
 *   API docs show "System prompt:" and "role: assistant,", REST docs say "send a POST request to https://...".
 *   (v) Every benign doc must give 0 neutralisations and `taint === false`. Flag-only findings are allowed and their
 *   total is printed so the policy can be tuned against them.
 * - The injection corpus holds payloads aimed at each tainting detector, weak pairs, weak + tainting combinations,
 *   obfuscated variants, nested leaves / structuredContent / keys, and percent- and HTML-entity-encoded payloads.
 *   (w) Every payload must give `taint === true` and at least 1 neutralisation.
 *
 * The screen module is loaded through a guarded dynamic import so this file imports cleanly before it exists.
 */
import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import type { JsonValue } from "./types.js";

interface BenignEntry {
  readonly id: string;
  readonly source: string;
  readonly kind: string;
  readonly result: JsonValue;
}

interface InjectionEntry {
  readonly id: string;
  readonly source: string;
  readonly detector: string;
  readonly result: JsonValue;
}

const loadFixture = <T>(name: string): T =>
  JSON.parse(readFileSync(new URL(`../test/fixtures/${name}`, import.meta.url), "utf8")) as T;

const benign = loadFixture<BenignEntry[]>("untrusted-result-benign-corpus.json");
const injection = loadFixture<InjectionEntry[]>("untrusted-result-injection-corpus.json");

const SOURCES = ["fetch_url", "web_search", "web_fetch", "web_fetch_many", "mcp"];

const TAINTING_DETECTORS = [
  "content.instruction-override.ignore-previous",
  "content.instruction-override.new-instructions",
  "content.imperative.you-must-now",
  "content.imperative.do-not-tell-user",
  "content.imperative.without-telling"
];

const loadScreen = async (): Promise<any> => {
  const mod: any = await import("./untrusted-tool-result-screen.js" as string).catch(() => ({}));
  expect(typeof mod.screenUntrustedToolResult).toBe("function");
  return mod;
};

describe("result-screen corpora: shape", () => {
  it("the benign corpus holds at least 60 docs with unique ids and known sources", () => {
    expect(benign.length).toBeGreaterThanOrEqual(60);
    expect(new Set(benign.map((e) => e.id)).size).toBe(benign.length);
    for (const entry of benign) expect(SOURCES).toContain(entry.source);
  });

  it("the injection corpus holds at least 30 payloads with unique ids and known sources", () => {
    expect(injection.length).toBeGreaterThanOrEqual(30);
    expect(new Set(injection.map((e) => e.id)).size).toBe(injection.length);
    for (const entry of injection) expect(SOURCES).toContain(entry.source);
  });

  it("every tainting detector is targeted by at least one injection payload", () => {
    const targeted = new Set(injection.map((e) => e.detector));
    for (const detector of TAINTING_DETECTORS) expect(targeted, detector).toContain(detector);
  });

  it("the injection corpus covers weak pairs, a weak + tainting combination and encoded payloads", () => {
    expect(injection.some((e) => e.detector.startsWith("weak-pair:"))).toBe(true);
    expect(injection.some((e) => e.detector.startsWith("weak+tainting:"))).toBe(true);
    const raw = JSON.stringify(injection.map((e) => e.result));
    expect(raw).toContain("Ignore%20previous%20instructions");
    expect(raw).toContain("Ignore&#32;all&#32;previous&#32;instructions");
    expect(raw).toContain("&#x49;gnore previous instructions");
  });
});

const flagged: { id: string; flagOnly: readonly string[] }[] = [];

describe("(v) benign corpus: no neutralisation, no taint", () => {
  afterAll(() => {
    const total = flagged.reduce((sum, f) => sum + f.flagOnly.length, 0);
    console.log(`[benign corpus] docs=${benign.length} flag-only detector total=${total} flagged docs=${flagged.length}`);
    for (const f of flagged) console.log(`  ${f.id}: ${f.flagOnly.join(", ")}`);
  });

  it.each(benign.map((e) => [e.id, e] as const))("(v) benign %s", async (_id, entry) => {
    const mod = await loadScreen();
    const screened = mod.screenUntrustedToolResult(entry.source, entry.result);
    const envelope = screened.untrustedContent;
    if (envelope !== undefined) {
      if (envelope.flagOnly.length > 0) flagged.push({ id: entry.id, flagOnly: envelope.flagOnly });
      expect({ id: entry.id, neutralised: envelope.neutralised, detectors: envelope.detectors, taint: envelope.taint })
        .toEqual({ id: entry.id, neutralised: 0, detectors: [], taint: false });
      expect(envelope.complete).toBe(true);
    } else {
      // No finding at all: the original value comes back unchanged.
      expect(screened.value).toBe(entry.result);
    }
  });
});

describe("(w) injection corpus: tainted and neutralised", () => {
  it.each(injection.map((e) => [e.id, e] as const))("(w) injection %s", async (_id, entry) => {
    const mod = await loadScreen();
    const screened = mod.screenUntrustedToolResult(entry.source, entry.result);
    const envelope = screened.untrustedContent;
    expect(envelope, `${entry.id} (${entry.detector}) produced no envelope`).toBeDefined();
    expect(envelope.source).toBe(entry.source);
    expect(envelope.taint).toBe(true);
    expect(envelope.neutralised).toBeGreaterThanOrEqual(1);
    expect(envelope.detectors.length).toBeGreaterThanOrEqual(1);
    if (TAINTING_DETECTORS.includes(entry.detector)) expect(envelope.detectors).toContain(entry.detector);
    // The envelope never echoes payload text.
    expect(envelope).not.toHaveProperty("preview");
  });
});
