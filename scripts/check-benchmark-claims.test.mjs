import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkBenchmarkClaims,
  checkLandingPageParity,
  checkOmegaDocs,
  computeClaimsSha256,
  extractFlagshipHighlights,
  extractMemoryProofCards,
  extractScoreboardRows,
  MANIFEST_SUITE_BY_CLAIM_ID,
  parseCliArgs,
  parseSha256Lock,
  validateClaimsSchema,
} from "./check-benchmark-claims.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CHECKER_SCRIPT = path.join(REPO_ROOT, "scripts/check-benchmark-claims.mjs");

function makeTempDir(t, prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeRel(root, relPath, content) {
  const full = path.join(root, relPath);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function buildSyntheticLandingPage(root, claims, rawBytes) {
  const canonicalSha = computeClaimsSha256(rawBytes);
  writeRel(root, "tests/fixtures/omega-benchmark-claims.json", rawBytes);

  const receiptBody = Buffer.from('{"receipt":"ok"}\n', "utf8");
  const receiptSha = computeClaimsSha256(receiptBody);
  writeRel(root, "docs/evidence/benchmarks/sealed.json", receiptBody);

  // Build suites covering every canonical benchmark id
  const suitesById = new Map();
  for (const entry of claims.benchmarks) {
    const suiteId = MANIFEST_SUITE_BY_CLAIM_ID[entry.id];
    const pctMatch = /^(\d+(?:\.\d+)?)%$/.exec(entry.headline);
    const ratioMatch = /^(\d+)\/(\d+)$/.exec(entry.counts ?? "");
    const existing = suitesById.get(suiteId);
    if (!existing) {
      const suite = {
        id: suiteId,
        benchmark: entry.name,
        score: entry.counts ? `${entry.counts} (${entry.headline})` : entry.headline,
        disclosure: `Internal evaluation (not independently verified). ${entry.cohort}`,
      };
      const isComposite =
        suiteId === "memory-longmemeval-beam-mab-locomo" ||
        suiteId === "tools-tau2-tau3-bfcl-autobench";
      if (!isComposite) {
        if (pctMatch) suite.percentage = Number(pctMatch[1]);
        if (ratioMatch) {
          suite.numerator = Number(ratioMatch[1]);
          suite.denominator = Number(ratioMatch[2]);
        }
        suite.model = entry.model;
      }
      suitesById.set(suiteId, suite);
    } else {
      existing.score += ` · ${entry.name} ${entry.counts ?? ""} (${entry.headline})`;
      existing.disclosure += ` ${entry.name} ${entry.headline} ${entry.counts ?? ""}`;
    }
  }

  writeRel(
    root,
    "src/data/benchmarks-manifest.json",
    `${JSON.stringify(
      {
        schemaVersion: 1,
        sourceOmegaClaimsSha256: canonicalSha,
        evidenceReceipts: {
          sealed: `docs/evidence/benchmarks/sealed.json#sha256=${receiptSha}`,
        },
        suites: [...suitesById.values()],
      },
      null,
      2,
    )}\n`,
  );

  // Build omega-r2/words.ts with scoreboard rows
  const rowLabels = {
    "beam-10m": "BEAM 100K–10M (Opt-In)",
  };
  const rowsSrc = claims.benchmarks
    .map((entry) => {
      const label = rowLabels[entry.id] ?? entry.name;
      let protocol = entry.cohort.replaceAll("'", "\\'");
      if (entry.id === "terminal-bench-2-0-dec14-h2h") {
        protocol =
          "+12.36 pp vs DeepAgents p = 0.0127; +8.99 pp NS vs Claude Code; Pi 66/89, OpenCode 67/89";
      } else if (entry.id === "aider-polyglot-225") {
        protocol = "zero-hidden-test evolutionary run (+1 task vs matched 212/225 seed, NS)";
      }
      const result = (
        entry.counts ? `${entry.counts} (${entry.headline})` : entry.headline
      ).replaceAll("'", "\\'");
      return `      {\n        benchmark: '${label.replaceAll("'", "\\'")}',\n        result: '${result}',\n        protocol: '${protocol}',\n      }`;
    })
    .join(",\n");
  writeRel(
    root,
    "src/components/product/omega-r2/words.ts",
    `export const benchmarks = {\n  sotaScoreboard: {\n    rows: [\n${rowsSrc}\n    ],\n  },\n};\n`,
  );

  // Build omega-r2/memory/words.ts
  const memoryEntries = claims.benchmarks.filter((b) => b.scope === "oss-omega-memory-opt-in");
  const memHeadline = memoryEntries
    .map((b) => `${b.name} ${b.counts ?? ""} (${b.headline})`)
    .join(" · ");
  writeRel(
    root,
    "src/components/product/omega-r2/memory/words.ts",
    `export const proof = {\n  cards: [\n    {\n      tag: 'Text Memory',\n      headline: '${memHeadline}',\n      body: 'Requires opt-in reconstructive: true mode. ${memHeadline}',\n      note: 'Opt-in mode disclosure: reconstructive: true.',\n    },\n  ],\n};\n`,
  );

  // Build papers/index.astro
  const allFigures = claims.benchmarks
    .map((b) => `${b.name} ${b.headline}${b.counts ? ` ${b.counts}` : ""}`)
    .join("; ");
  writeRel(
    root,
    "src/pages/papers/index.astro",
    `---\nconst monographs = [\n  {\n    label: 'Flagship Technical Report',\n    highlights: '${allFigures.replaceAll("'", "\\'")}',\n  },\n];\n---\n`,
  );

  // Build methodology post & cross-page disclosure files
  writeRel(
    root,
    "src/content/blog/omega-benchmarks-methodology-configs-and-caveats.mdx",
    `# Methodology\n${allFigures}\nTerminal-Bench 4.1 dual-family gpt-6.2-astra + claude-opus-5-5 multi-model; exploratory 48/66 (72.73%) best-of union of 2 runs.\n`,
  );
  for (const rel of [
    "src/content/research/omega-technical-report.mdx",
    "src/content/research/agent-harness-engineering.mdx",
    "src/content/blog/introducing-omega-open-source-framework-long-running-agents.mdx",
    "src/components/research-r3/OmegaBenchmarkExplorer.astro",
    "src/components/research-r3/HarnessBenchmarkExplorer.astro",
    "src/data/llms-footer.md",
  ]) {
    writeRel(
      root,
      rel,
      `Terminal-Bench 4.1 43/66 (65.15%, dual-family gpt-6.2-astra + claude-opus-5-5, multi-model; exploratory 48/66 = 72.73% best-of union of 2 runs).\n`,
    );
  }
}

test("README.md matches release/benchmark-claims.json schema and SHA-256 lock with zero drift", () => {
  const rawBytes = readFileSync(path.join(REPO_ROOT, "release/benchmark-claims.json"));
  const claims = JSON.parse(rawBytes.toString("utf8"));
  const lock = parseSha256Lock(
    readFileSync(path.join(REPO_ROOT, "release/benchmark-claims.sha256"), "utf8"),
  );
  assert.ok(lock, "release/benchmark-claims.sha256 parses cleanly");
  assert.equal(lock.target, "release/benchmark-claims.json");
  const readmeText = readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
  const reproduceText = readFileSync(path.join(REPO_ROOT, "bench/REPRODUCE.md"), "utf8");
  const memoryBenchPath = path.join(REPO_ROOT, "docs/public-docs/memory/benchmarks.md");
  const memoryBenchmarksText = existsSync(memoryBenchPath)
    ? readFileSync(memoryBenchPath, "utf8")
    : null;
  assert.deepEqual(
    checkBenchmarkClaims({
      readmeText,
      reproduceText,
      memoryBenchmarksText,
      claims,
      rawBytes,
      expectedSha256: lock.sha256,
    }),
    [],
  );
});

test("validateClaimsSchema rejects malformed schema, duplicate ids, independent audit overclaims, and missing multi-model disclosure", () => {
  const problems = validateClaimsSchema({
    schemaVersion: 2,
    date: "2026/12/14",
    status: "independently-audited",
    benchmarks: [
      {
        id: "terminal-bench-4-1",
        name: "Terminal-Bench 4.1",
        headline: "65.15%",
        counts: "43/66",
        model: "claude-opus-5-5-led",
        cohort: "66/66",
        scope: "oss-runtime",
      },
      {
        id: "terminal-bench-4-1",
        name: "Duplicate",
        headline: "65.15%",
        counts: "43/66",
        model: "gpt-6.2-astra + claude-opus-5-5 (multi-model)",
        cohort: "66/66",
        scope: "oss-runtime",
      },
      {
        id: "beam-10m",
        name: "BEAM 10M",
        headline: "75.74%",
        counts: "200/200",
        model: "claude-opus-5-5",
        cohort: "200/200",
        scope: "oss-omega-memory-opt-in",
      },
    ],
  });
  assert.ok(problems.some((p) => /schemaVersion must be 1/.test(p)));
  assert.ok(problems.some((p) => /YYYY-MM-DD/.test(p)));
  assert.ok(problems.some((p) => /independent audit/.test(p)));
  assert.ok(problems.some((p) => /duplicate benchmark id/.test(p)));
  assert.ok(problems.some((p) => /terminal-bench-4-1.*'-led'/.test(p)));
  assert.ok(problems.some((p) => /terminal-bench-4-1.*dual-family/.test(p)));
  assert.ok(problems.some((p) => /beam-10m.*2-model/.test(p)));
});

test("rejects drifted SHA-256 lock and cross-repo peer byte mismatch", () => {
  const rawBytes = Buffer.from('{"schemaVersion":1}\n', "utf8");
  const expectedSha256 = computeClaimsSha256(rawBytes);
  const claims = { benchmarks: [] };
  const okProblems = checkBenchmarkClaims({
    readmeText: "",
    claims,
    rawBytes,
    expectedSha256,
    peerRawBytes: Buffer.from('{"schemaVersion":1}\n', "utf8"),
  });
  assert.deepEqual(okProblems, []);

  const driftedLock = checkBenchmarkClaims({
    readmeText: "",
    claims,
    rawBytes,
    expectedSha256: "0".repeat(64),
  });
  assert.ok(driftedLock.some((p) => /does not match release\/benchmark-claims\.sha256/.test(p)));

  const driftedPeer = checkBenchmarkClaims({
    readmeText: "",
    claims,
    rawBytes,
    expectedSha256,
    peerRawBytes: Buffer.from('{"schemaVersion":1} \n', "utf8"),
    peerLabel: "landing-page fixture",
  });
  assert.ok(driftedPeer.some((p) => /Cross-repo SHA-256 mismatch.*landing-page fixture/.test(p)));
});

test("rejects drifted figures, single-model or -led TB 4.1 labels, overstated Aider RSI, and 138.6× table headlines", () => {
  const claims = { benchmarks: [{ id: "t", name: "Test", headline: "98.60%", counts: "493/500" }] };
  const badReadme = [
    "| **Terminal** | Terminal-Bench 4.1 | Pure single-model `claude-opus-5-5` | **65.15%** (`43/66`) |",
    "| **Terminal** | Terminal-Bench 4.1 | `claude-opus-5-5`-led (multi-model) | **65.15%** (`43/66`) |",
    "| **Polyglot** | Aider Polyglot-225 | `claude-opus-5-5` | **99.56%** (`224/225`; zero-hidden-test RSI) |",
    "| **138.6× Cold P95** |",
    "## Why always Omega",
    "Why Omega is the ultimate framework with 138.6×.",
    "## Next",
  ].join("\n");
  const problems = checkBenchmarkClaims({ readmeText: badReadme, claims });
  assert.ok(problems.some((p) => /98\.60%/.test(p)));
  assert.ok(problems.some((p) => /493\/500/.test(p)));
  assert.ok(problems.some((p) => /Terminal-Bench 4\.1.*multi-model/.test(p)));
  assert.ok(problems.some((p) => /'-led' attribution on Terminal-Bench 4\.1/.test(p)));
  assert.ok(problems.some((p) => /overstated "zero-hidden-test RSI"/.test(p)));
  assert.ok(problems.some((p) => /bold table headline/.test(p)));
  assert.ok(problems.some((p) => /Why always Omega.*138\.6/.test(p)));
  assert.ok(problems.some((p) => /ultimate framework/.test(p)));
});

test("negative control: a 0.1% numeric drift in README.md fails both unit check and CLI exit 1", (t) => {
  const rawBytes = readFileSync(path.join(REPO_ROOT, "release/benchmark-claims.json"));
  const claims = JSON.parse(rawBytes.toString("utf8"));
  const lockText = readFileSync(path.join(REPO_ROOT, "release/benchmark-claims.sha256"), "utf8");
  const readmeText = readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");

  // 1) Primary drift: replace all 65.15% with 65.25% (+0.1% drift)
  const driftedPrimary = readmeText.replaceAll("65.15%", "65.25%");
  const primaryProblems = checkBenchmarkClaims({ readmeText: driftedPrimary, claims });
  assert.ok(
    primaryProblems.some((p) => /65\.15%/.test(p)),
    `expected 0.1% primary drift to be rejected, got: ${JSON.stringify(primaryProblems)}`,
  );

  // 2) Secondary-mention drift: keep table row at 65.15% but drift one 43/66 summary mention to 65.25%
  const driftedSecondary = `${readmeText}\nSummary note: Terminal-Bench 4.1 65.25% (\`43/66\`).\n`;
  const secondaryProblems = checkBenchmarkClaims({ readmeText: driftedSecondary, claims });
  assert.ok(
    secondaryProblems.some((p) => /drifted percentage 65\.25%.*43\/66.*expected 65\.15%/.test(p)),
    `expected 0.1% secondary drift to be rejected, got: ${JSON.stringify(secondaryProblems)}`,
  );

  // 3) Real CLI subprocess negative control: exit code 1 on 0.1% README drift
  const tmpRepo = makeTempDir(t, "omega-claims-readme-drift-");
  writeRel(tmpRepo, "release/benchmark-claims.json", rawBytes);
  writeRel(tmpRepo, "release/benchmark-claims.sha256", lockText);
  writeRel(tmpRepo, "README.md", driftedPrimary);
  const res = spawnSync(process.execPath, [CHECKER_SCRIPT, "--repo-root", tmpRepo], {
    encoding: "utf8",
  });
  assert.equal(res.status, 1, `expected CLI exit 1 on 0.1% README drift, got ${res.status}`);
  assert.match(res.stderr, /65\.15%/);
});

test("rejects a superseded prior figure repeated without its prior label", () => {
  const claims = {
    benchmarks: [
      {
        id: "t",
        name: "Bench X",
        headline: "94.71%",
        counts: "197/208",
        cohort: "partial run (prior model-a Cohort-36: 34/36 = 94.44%)",
      },
    ],
  };
  const labelled =
    "| Bench X | **94.71%** (`197/208`; prior `34/36`) |\nmodel-a evaluations (`94.44%` `34/36` Bench X (prior cohort))\n";
  assert.deepEqual(checkBenchmarkClaims({ readmeText: labelled, claims }), []);
  const unlabelled =
    "| Bench X | **94.71%** (`197/208`; prior `34/36`) |\nmodel-a evaluations (`94.44%` `34/36` Bench X, `0.77` Other)\n";
  const problems = checkBenchmarkClaims({ readmeText: unlabelled, claims });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /README\.md:2 shows superseded Bench X figure 34\/36/);
});

test("rejects single-model or -led Terminal-Bench 4.1 attribution in bench/REPRODUCE.md", () => {
  const claims = { benchmarks: [] };
  const badReproduce = [
    "For **Terminal-Bench 2.1** (89 tasks) and **Terminal-Bench 4.1** (66 official Harbor tasks), switch only -d and the locked single model:",
    "# Terminal-Bench 4.1 (66 tasks: 63 CPU + 3 GPU, e.g. pure single-model claude-opus-5-5)",
    "Terminal-Bench 4.1 used a claude-opus-5-5-led setup.",
  ].join("\n");
  const problems = checkBenchmarkClaims({ readmeText: "", reproduceText: badReproduce, claims });
  assert.ok(problems.some((p) => /bench\/REPRODUCE\.md:1.*single-model\/pure/.test(p)));
  assert.ok(problems.some((p) => /bench\/REPRODUCE\.md:2.*single-model\/pure/.test(p)));
  assert.ok(problems.some((p) => /bench\/REPRODUCE\.md:3.*'-led' attribution/.test(p)));

  const goodReproduce = [
    "For **Terminal-Bench 4.1** (66 official Harbor tasks), the sealed 65.15% (43/66) v60-k1 headline run used dual-family gpt-6.2-astra + claude-opus-5-5 with fallbacks (not a single-model run). Example single-model config below may score differently.",
    "# Terminal-Bench 4.1 (66 tasks: 63 CPU + 3 GPU)",
  ].join("\n");
  assert.deepEqual(
    checkBenchmarkClaims({ readmeText: "", reproduceText: goodReproduce, claims }),
    [],
  );
});

test("checkOmegaDocs enforces opt-in reconstructive and internal-evaluation disclosures", () => {
  const badDocs = "Omega Memory benchmarks on LongMemEval-S.";
  const problems = checkOmegaDocs({ memoryBenchmarksText: badDocs });
  assert.equal(problems.length, 2);
  assert.ok(problems.some((p) => /reconstructive: true/.test(p)));
  assert.ok(problems.some((p) => /internal evaluations, not independently verified/.test(p)));
});

test("cross-repo --landing-page-dir verifies all 12 surfaces and rejects 0.1% drift on every surface (fail closed exit 1)", (t) => {
  const rawBytes = readFileSync(path.join(REPO_ROOT, "release/benchmark-claims.json"));
  const claims = JSON.parse(rawBytes.toString("utf8"));
  const landingDir = makeTempDir(t, "omega-landing-page-valid-");
  buildSyntheticLandingPage(landingDir, claims, rawBytes);

  // Clean synthetic landing-page passes with 0 mismatches
  const clean = checkLandingPageParity({ landingPageDir: landingDir, claims, rawBytes });
  assert.deepEqual(clean.problems, []);
  assert.equal(clean.surfacesChecked.length, 12);
  assert.equal(clean.benchmarksVerified, claims.benchmarks.length);

  // CLI subprocess passes and writes diff report JSON
  const reportPath = path.join(makeTempDir(t, "omega-claims-report-"), "parity.json");
  const passRes = spawnSync(
    process.execPath,
    [CHECKER_SCRIPT, "--landing-page-dir", landingDir, "--diff-report", reportPath],
    { encoding: "utf8" },
  );
  assert.equal(passRes.status, 0, passRes.stderr);
  assert.match(passRes.stdout, /landing-page=MATCH \(12 surfaces, 0 mismatches\)/);
  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  assert.equal(report.status, "PASS");
  assert.equal(report.mismatches, 0);
  assert.equal(report.benchmarksChecked, claims.benchmarks.length);

  // Negative controls: 0.1% drift on each landing-page surface must fail exit 1
  const mutations = [
    {
      name: "0.1% drift in tests/fixtures/omega-benchmark-claims.json",
      rel: "tests/fixtures/omega-benchmark-claims.json",
      from: "65.15%",
      to: "65.25%",
      expectRe: /Cross-repo SHA-256 mismatch/,
    },
    {
      name: "0.1% numeric drift in src/data/benchmarks-manifest.json percentage",
      rel: "src/data/benchmarks-manifest.json",
      from: '"percentage": 94.71',
      to: '"percentage": 94.81',
      expectRe: /percentage 94\.81 !== canonical 94\.71/,
    },
    {
      name: "0.1% drift in src/components/product/omega-r2/words.ts scoreboard row",
      rel: "src/components/product/omega-r2/words.ts",
      from: "65.15%",
      to: "65.25%",
      expectRe: /omega-r2\/words\.ts.*missing headline 65\.15%/,
    },
    {
      name: "0.1% drift in src/components/product/omega-r2/memory/words.ts Text Memory card",
      rel: "src/components/product/omega-r2/memory/words.ts",
      from: "98.60%",
      to: "98.70%",
      expectRe: /memory\/words\.ts.*missing headline 98\.60%/,
    },
    {
      name: "0.1% drift in src/pages/papers/index.astro flagship highlights",
      rel: "src/pages/papers/index.astro",
      from: "87.64%",
      to: "87.74%",
      expectRe: /papers\/index\.astro.*missing headline 87\.64%/,
    },
    {
      name: "0.1% drift in methodology blog post",
      rel: "src/content/blog/omega-benchmarks-methodology-configs-and-caveats.mdx",
      from: "73.03%",
      to: "73.13%",
      expectRe: /omega-benchmarks-methodology-configs-and-caveats\.mdx.*missing headline 73\.03%/,
    },
    {
      name: "single-model TB 4.1 misattribution in research monograph",
      rel: "src/content/research/omega-technical-report.mdx",
      from: "dual-family gpt-6.2-astra + claude-opus-5-5, multi-model",
      to: "pure single-model claude-opus-5-5",
      expectRe: /omega-technical-report\.mdx:1.*single-model\/pure/,
    },
    {
      name: "tampered evidence receipt SHA-256",
      rel: "docs/evidence/benchmarks/sealed.json",
      from: '"ok"',
      to: '"tampered"',
      expectRe: /evidenceReceipts\.sealed SHA-256 mismatch/,
    },
  ];

  for (const m of mutations) {
    const mutDir = makeTempDir(t, "omega-landing-page-mut-");
    buildSyntheticLandingPage(mutDir, claims, rawBytes);
    const targetPath = path.join(mutDir, m.rel);
    const original = readFileSync(targetPath, "utf8");
    assert.ok(original.includes(m.from), `fixture ${m.rel} contains "${m.from}"`);
    writeFileSync(targetPath, original.replace(m.from, m.to), "utf8");

    const failRes = spawnSync(process.execPath, [CHECKER_SCRIPT, "--landing-page-dir", mutDir], {
      encoding: "utf8",
    });
    assert.equal(failRes.status, 1, `${m.name}: expected exit 1, got ${failRes.status}`);
    assert.match(failRes.stderr, m.expectRe, `${m.name}: stderr=${failRes.stderr}`);
  }

  // Missing landing-page directory fails closed with exit 1
  const missingDir = path.join(landingDir, "does-not-exist");
  const missingRes = spawnSync(
    process.execPath,
    [CHECKER_SCRIPT, "--landing-page-dir", missingDir],
    { encoding: "utf8" },
  );
  assert.equal(missingRes.status, 1);
  assert.match(missingRes.stderr, /Landing-page directory not found/);
});

test("deterministic TS/Astro extractors and parseCliArgs handle flags and env vars", () => {
  const rows = extractScoreboardRows(
    `export const benchmarks = { sotaScoreboard: { rows: [{ benchmark: 'Foo', result: '99.0%', protocol: 'bar' }] } };`,
  );
  assert.equal(rows?.length, 1);
  assert.equal(rows[0].benchmark, "Foo");
  assert.equal(rows[0].result, "99.0%");

  const cards = extractMemoryProofCards(
    `export const proof = { cards: [{ tag: 'Text Memory', headline: '98.60%', body: 'reconstructive: true' }] };`,
  );
  assert.equal(cards?.length, 1);
  assert.equal(cards[0].headline, "98.60%");

  assert.equal(
    extractFlagshipHighlights(
      `const x = { label: 'Flagship Technical Report', highlights: '65.15%' };`,
    ),
    "65.15%",
  );

  const parsed = parseCliArgs(
    ["--landing-page-dir", "/tmp/lp", "--diff-report", "/tmp/out.json", "--json"],
    {},
  );
  assert.equal(parsed.landingPageDir, path.resolve("/tmp/lp"));
  assert.equal(parsed.diffReportPath, path.resolve("/tmp/out.json"));
  assert.equal(parsed.jsonOutput, true);
});
