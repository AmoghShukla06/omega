import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createPrefixedIdentifier, trimEdgeHyphens } from "./identifiers.js";

describe("identifier generation", () => {
  it("keeps 100k concurrently generated identifiers unique", async () => {
    const ids = await Promise.all(
      Array.from({ length: 100_000 }, () =>
        Promise.resolve().then(() => createPrefixedIdentifier("chat"))
      )
    );

    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every((id) =>
      /^chat-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)
    )).toBe(true);
  });

  it("finds no unrecorded identifier built from the clock or Math.random alone in any tracked source file outside the recorded research directories", () => {
    // The scan parses every tracked source file (not a list of files) and fails on a clock- or
    // random-built identifier that is neither fixed nor recorded with its reason in
    // scripts/weak-identifier-exemptions.json; see scripts/check-weak-identifiers.mjs. The research
    // directories that file names as out of scope (rsi/, bench/harnesses/, docs/programs/) are listed by
    // the report, not checked: their sites are reported for those tracks, not fixed here.
    const root = fileURLToPath(new URL("../../../", import.meta.url));
    const run = spawnSync(process.execPath, ["scripts/check-weak-identifiers.mjs", "--json"], {
      cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024
    });
    expect(run.status, run.stderr).toBe(0);
    const report = JSON.parse(run.stdout) as {
      ok: boolean; filesScanned: number; unrecorded: unknown[]; staleSites: unknown[];
      outOfScope: Array<{ file: string; scope: string }>;
    };
    expect(report.unrecorded).toEqual([]);
    expect(report.staleSites).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.filesScanned).toBeGreaterThan(1000);
    // The out-of-scope list is pinned: widening it (for example to a shipped package) must change this test.
    const exemptions = JSON.parse(readFileSync(join(root, "scripts/weak-identifier-exemptions.json"), "utf8")) as {
      outOfScope: Array<{ path: string }>;
    };
    expect(exemptions.outOfScope.map((scope) => scope.path).sort()).toEqual(["bench/harnesses/", "rsi/"]);
    expect(report.outOfScope.every((finding) => !finding.file.startsWith("packages/"))).toBe(true);
  }, 180_000);
});

describe("trimEdgeHyphens", () => {
  it("returns what the edge-hyphen regex returned, for every short shape", () => {
    const samples = ["", "-", "--", "a", "-a", "a-", "--a--", "a-b", "-a-b-", "---a---b---", "a--", "--a", "a-.-b", ".-a-.", "-:-"];
    for (const sample of samples) expect(trimEdgeHyphens(sample), JSON.stringify(sample)).toBe(sample.replace(/^-+|-+$/g, ""));
  });

  it("trims a long run of hyphens inside a value in linear time", () => {
    const value = `a${"-".repeat(500_000)}b`;
    const started = performance.now();
    expect(trimEdgeHyphens(`--${value}--`)).toBe(value);
    expect(trimEdgeHyphens("-".repeat(500_000))).toBe("");
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
