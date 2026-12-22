#!/usr/bin/env node
// Verifies that release/benchmark-claims.json matches its schema and SHA-256 lock,
// that README.md, bench/REPRODUCE.md, and docs/ stay in sync on every canonical benchmark row,
// that companion Apache-2.0 TrajectDB does not headline the 138.6× needle-query tail,
// and (via --peer / --landing-page-dir / BENCHMARK_CLAIMS_LANDING_PAGE_DIR) that
// cross-repo website, papers, manifest, and methodology surfaces match byte-for-byte
// and figure-for-figure with zero numeric drift.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLAIMS_REL_PATH = "release/benchmark-claims.json";
const LOCK_REL_PATH = "release/benchmark-claims.sha256";
const SHA256_RE = /^[0-9a-f]{64}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export const MANIFEST_SUITE_BY_CLAIM_ID = Object.freeze({
  "terminal-bench-4-1": "terminal-bench-4-1",
  "terminal-bench-2-1": "terminal-bench-2-1",
  "terminal-bench-2-0-dec14-h2h": "terminal-bench-2-0-dec14-h2h",
  "swe-bench-pro-v2": "swe-bench-pro-v2",
  "swe-atlas-qna-aa": "swe-atlas-qna-aa",
  "livecodebench-v6": "livecodebench-v6",
  "codeforces-gm-100": "codeforces-gm-100",
  "design2code-hard": "design2code-hard",
  "mcp-bench": "mcp-bench",
  "trajectdb-parity": "trajectdb-vs-clickhouse-24q",
  "longmemeval-s": "memory-longmemeval-beam-mab-locomo",
  "beam-10m": "memory-longmemeval-beam-mab-locomo",
  "tau2-bench": "tools-tau2-tau3-bfcl-autobench",
  "bfcl-v4": "tools-tau2-tau3-bfcl-autobench",
  "aider-polyglot-225": "aider-polyglot-225",
  "meta-gaia2-core-5": "meta-gaia2",
});

export const SCOREBOARD_MATCH_BY_CLAIM_ID = Object.freeze({
  "terminal-bench-4-1": /Terminal-Bench 4\.1/,
  "terminal-bench-2-1": /Terminal-Bench 2\.1/,
  "terminal-bench-2-0-dec14-h2h": /Terminal-Bench 2\.0/,
  "swe-bench-pro-v2": /SWE-bench Pro V2/,
  "swe-atlas-qna-aa": /SWE-Atlas-QnA-AA/,
  "livecodebench-v6": /LiveCodeBench v6/,
  "codeforces-gm-100": /Codeforces GM-100/,
  "design2code-hard": /Design2Code-HARD/,
  "mcp-bench": /MCP-Bench/,
  "trajectdb-parity": /TrajectDB/,
  "longmemeval-s": /LongMemEval-S/,
  "beam-10m": /BEAM 100K–10M/,
  "tau2-bench": /tau2-bench v1\.0\.1/,
  "bfcl-v4": /BFCL v4/,
  "aider-polyglot-225": /Aider Polyglot-225/,
  "meta-gaia2-core-5": /Meta GAIA2/,
});

const CROSS_PAGE_DISCLOSURE_FILES = Object.freeze([
  "src/content/research/omega-technical-report.mdx",
  "src/content/research/agent-harness-engineering.mdx",
  "src/content/blog/introducing-omega-open-source-framework-long-running-agents.mdx",
  "src/components/research-r3/OmegaBenchmarkExplorer.astro",
  "src/components/research-r3/HarnessBenchmarkExplorer.astro",
  "src/data/llms-footer.md",
]);

export function computeClaimsSha256(rawBytes) {
  return createHash("sha256").update(rawBytes).digest("hex");
}

export function parseSha256Lock(lockText) {
  const trimmed = String(lockText ?? "").trim();
  const match = /^([0-9a-f]{64})(?:\s+\*?(.+))?$/.exec(trimmed);
  if (!match) return null;
  return {
    sha256: match[1],
    target: match[2]?.trim() ?? null,
  };
}

export function validateClaimsSchema(claims) {
  const problems = [];
  if (!claims || typeof claims !== "object" || Array.isArray(claims)) {
    return ["release/benchmark-claims.json must be a JSON object"];
  }
  if (claims.schemaVersion !== 1) {
    problems.push(
      `release/benchmark-claims.json schemaVersion must be 1 (got ${JSON.stringify(claims.schemaVersion)})`,
    );
  }
  if (typeof claims.date !== "string" || !ISO_DATE_RE.test(claims.date)) {
    problems.push(
      `release/benchmark-claims.json date must be YYYY-MM-DD (got ${JSON.stringify(claims.date)})`,
    );
  }
  if (typeof claims.status !== "string" || claims.status.trim().length === 0) {
    problems.push("release/benchmark-claims.json must declare a non-empty status");
  } else if (
    /independently-audited/i.test(claims.status) &&
    !/not-independently-audited/i.test(claims.status)
  ) {
    problems.push(
      `release/benchmark-claims.json status "${claims.status}" claims independent audit without audit evidence`,
    );
  }
  if (!Array.isArray(claims.benchmarks) || claims.benchmarks.length === 0) {
    problems.push("release/benchmark-claims.json must define a non-empty benchmarks array");
    return problems;
  }

  const seenIds = new Set();
  for (const entry of claims.benchmarks) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      problems.push("release/benchmark-claims.json contains a non-object benchmark entry");
      continue;
    }
    for (const field of ["id", "name", "headline", "model", "cohort", "scope"]) {
      if (typeof entry[field] !== "string" || entry[field].trim().length === 0) {
        problems.push(
          `release/benchmark-claims.json entry ${entry.id ?? "<missing-id>"} is missing required string field "${field}"`,
        );
      }
    }
    if (
      entry.counts !== null &&
      (typeof entry.counts !== "string" || entry.counts.trim().length === 0)
    ) {
      problems.push(
        `release/benchmark-claims.json entry ${entry.id ?? "<missing-id>"} counts must be null or a non-empty string`,
      );
    }
    if (typeof entry.id === "string" && entry.id.trim().length > 0) {
      if (seenIds.has(entry.id)) {
        problems.push(`release/benchmark-claims.json has duplicate benchmark id "${entry.id}"`);
      }
      seenIds.add(entry.id);
    }
    if (entry.id === "terminal-bench-4-1") {
      if (typeof entry.model === "string" && !/multi-model/i.test(entry.model)) {
        problems.push(
          `release/benchmark-claims.json entry terminal-bench-4-1 model must disclose multi-model (got "${entry.model}")`,
        );
      }
      if (typeof entry.model === "string" && /(?:-led\b|\bled\s+by\b)/i.test(entry.model)) {
        problems.push(
          `release/benchmark-claims.json entry terminal-bench-4-1 model must not use single-model '-led' attribution (got "${entry.model}")`,
        );
      }
      if (
        typeof entry.model === "string" &&
        (!/gpt-6\.2-astra/i.test(entry.model) || !/claude-opus-5-5/i.test(entry.model))
      ) {
        problems.push(
          `release/benchmark-claims.json entry terminal-bench-4-1 model must disclose dual-family gpt-6.2-astra + claude-opus-5-5 (got "${entry.model}")`,
        );
      }
      if (typeof entry.cohort === "string" && /(?:-led\b|\bled\s+by\b)/i.test(entry.cohort)) {
        problems.push(
          "release/benchmark-claims.json entry terminal-bench-4-1 cohort must not use single-model '-led' attribution",
        );
      }
    }
    if (
      entry.id === "beam-10m" &&
      typeof entry.model === "string" &&
      !/2-model/i.test(entry.model)
    ) {
      problems.push(
        `release/benchmark-claims.json entry beam-10m model must disclose 2-model scout/zoom setup (got "${entry.model}")`,
      );
    }
    if (
      entry.id === "trajectdb-parity" &&
      typeof entry.headline === "string" &&
      /138\.6/.test(entry.headline)
    ) {
      problems.push(
        "release/benchmark-claims.json entry trajectdb-parity must headline 1.94× per-query median, not 138.6× tail P95",
      );
    }
  }
  return problems;
}

function skipWhitespaceAndComments(src, idx) {
  let i = idx;
  while (i < src.length) {
    const ch = src[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i += 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      i += 2;
      while (i < src.length && src[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    break;
  }
  return i;
}

function readJsStringLiteral(src, startIdx) {
  const quote = src[startIdx];
  if (quote !== "'" && quote !== '"' && quote !== "`") return null;
  let i = startIdx + 1;
  let out = "";
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") {
      const next = src[i + 1];
      if (next === "n") out += "\n";
      else if (next === "r") out += "\r";
      else if (next === "t") out += "\t";
      else if (next === "'" || next === '"' || next === "`" || next === "\\") out += next;
      else if (next !== undefined) out += next;
      i += 2;
      continue;
    }
    if (ch === quote) {
      return { value: out, end: i + 1 };
    }
    out += ch;
    i += 1;
  }
  return null;
}

function findMatchingBracket(src, openIdx, openChar, closeChar) {
  let depth = 0;
  let i = openIdx;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const str = readJsStringLiteral(src, i);
      if (!str) return -1;
      i = str.end;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      i += 2;
      while (i < src.length && src[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

function parseSimpleObjectFields(objSrc) {
  const fields = {};
  let i = 1; // skip leading '{'
  const limit = objSrc.length - 1;
  while (i < limit) {
    i = skipWhitespaceAndComments(objSrc, i);
    if (i >= limit) break;
    if (objSrc[i] === ",") {
      i += 1;
      continue;
    }
    let key = null;
    if (objSrc[i] === "'" || objSrc[i] === '"') {
      const k = readJsStringLiteral(objSrc, i);
      if (!k) break;
      key = k.value;
      i = k.end;
    } else {
      const keyMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)/.exec(objSrc.slice(i, limit));
      if (!keyMatch) break;
      key = keyMatch[1];
      i += keyMatch[0].length;
    }
    i = skipWhitespaceAndComments(objSrc, i);
    if (objSrc[i] !== ":") break;
    i = skipWhitespaceAndComments(objSrc, i + 1);
    if (objSrc[i] === "'" || objSrc[i] === '"' || objSrc[i] === "`") {
      const val = readJsStringLiteral(objSrc, i);
      if (!val) break;
      fields[key] = val.value;
      i = val.end;
    } else if (objSrc[i] === "{") {
      const end = findMatchingBracket(objSrc, i, "{", "}");
      if (end === -1) break;
      i = end + 1;
    } else if (objSrc[i] === "[") {
      const end = findMatchingBracket(objSrc, i, "[", "]");
      if (end === -1) break;
      i = end + 1;
    } else {
      const valMatch = /^([^,\n\r}]+)/.exec(objSrc.slice(i, limit));
      if (!valMatch) break;
      const raw = valMatch[1].trim();
      if (raw === "true") fields[key] = true;
      else if (raw === "false") fields[key] = false;
      else if (raw === "null") fields[key] = null;
      else if (/^-?\d+(?:\.\d+)?$/.test(raw)) fields[key] = Number(raw);
      else fields[key] = raw;
      i += valMatch[0].length;
    }
  }
  return fields;
}

function extractArrayObjectsAfterKey(src, anchorPattern, arrayKey) {
  const anchorMatch = anchorPattern.exec(src);
  if (!anchorMatch) return null;
  const searchFrom = anchorMatch.index + anchorMatch[0].length;
  const keyRe = new RegExp(`\\b${arrayKey}\\s*:\\s*\\[`, "g");
  keyRe.lastIndex = searchFrom;
  const keyMatch = keyRe.exec(src);
  if (!keyMatch) return null;
  const openBracket = keyMatch.index + keyMatch[0].length - 1;
  const closeBracket = findMatchingBracket(src, openBracket, "[", "]");
  if (closeBracket === -1) return null;
  const inner = src.slice(openBracket + 1, closeBracket);
  const objects = [];
  let i = 0;
  while (i < inner.length) {
    i = skipWhitespaceAndComments(inner, i);
    if (i >= inner.length) break;
    if (inner[i] === ",") {
      i += 1;
      continue;
    }
    if (inner[i] === "{") {
      const end = findMatchingBracket(inner, i, "{", "}");
      if (end === -1) break;
      objects.push(parseSimpleObjectFields(inner.slice(i, end + 1)));
      i = end + 1;
    } else {
      i += 1;
    }
  }
  return objects;
}

export function extractScoreboardRows(wordsSource) {
  return extractArrayObjectsAfterKey(wordsSource, /\bsotaScoreboard\s*:\s*\{/, "rows");
}

export function extractMemoryProofCards(memoryWordsSource) {
  return extractArrayObjectsAfterKey(
    memoryWordsSource,
    /\bexport\s+const\s+proof\s*=\s*\{/,
    "cards",
  );
}

export function extractFlagshipHighlights(papersSource) {
  const labelIdx = papersSource.indexOf("label: 'Flagship Technical Report'");
  const altIdx =
    labelIdx !== -1 ? labelIdx : papersSource.indexOf('label: "Flagship Technical Report"');
  if (altIdx === -1) return null;
  const rest = papersSource.slice(altIdx);
  const keyMatch = /\bhighlights\s*:\s*/.exec(rest);
  if (!keyMatch) return null;
  const valStart = keyMatch.index + keyMatch[0].length;
  const parsed = readJsStringLiteral(rest, valStart);
  return parsed ? parsed.value : null;
}

export function checkOmegaDocs({ memoryBenchmarksText = null } = {}) {
  const problems = [];
  if (typeof memoryBenchmarksText === "string") {
    if (!memoryBenchmarksText.includes("reconstructive: true")) {
      problems.push(
        "docs/public-docs/memory/benchmarks.md must disclose opt-in reconstructive: true mode for December 2026 Omega Memory evaluations",
      );
    }
    if (!/internal evaluations,\s*not independently verified/i.test(memoryBenchmarksText)) {
      problems.push(
        "docs/public-docs/memory/benchmarks.md must state that December 2026 Omega Memory evaluations are internal evaluations, not independently verified",
      );
    }
  }
  return problems;
}

function checkCrossPageDisclosures(relPath, content) {
  const problems = [];
  const lines = content.split(/\r?\n/u);
  lines.forEach((line, i) => {
    const loc = `${relPath}:${i + 1}`;
    const mentionsTb41 =
      line.includes("Terminal-Bench 4.1") ||
      (line.includes("TB 4.1") && (line.includes("v60-k1") || line.includes("43/66")));
    if (mentionsTb41) {
      // Inspect only the clauses/sentences referring to Terminal-Bench 4.1 so multi-benchmark
      // paragraphs describing pure single-model TB 2.1 in a later clause do not false-positive.
      const clauses = line.split(
        /(?<=\.)\s+|,\s+plus\s+|,\s+(?:and\s+)?(?=Terminal-Bench\s+2|SWE-bench|LiveCodeBench|Codeforces|Design2Code|MCP-Bench|Meta\s+GAIA2|TrajectDB)/u,
      );
      for (const clause of clauses) {
        const clauseMentionsTb41 =
          clause.includes("Terminal-Bench 4.1") ||
          (clause.includes("TB 4.1") && (clause.includes("v60-k1") || clause.includes("43/66")));
        if (!clauseMentionsTb41) continue;
        if (/(?:`?-led\b|\bled\s+by\b)/i.test(clause)) {
          problems.push(
            `${loc} uses single-model '-led' attribution on Terminal-Bench 4.1; credit dual-family gpt-6.2-astra + claude-opus-5-5`,
          );
        }
        const hasSingleModelDisclaimer =
          /\bnot\s+(?:a\s+)?(?:single-run\s+or\s+)?single-model\b/i.test(clause);
        if (
          /(?:pure\s+(?:single-model|claude-opus-5-5)|locked\s+single\s+model)/i.test(clause) ||
          (/\bsingle-model\b/i.test(clause) && !hasSingleModelDisclaimer)
        ) {
          problems.push(
            `${loc} labels Terminal-Bench 4.1 as single-model/pure; 43/66 is a dual-family multi-model run`,
          );
        }
      }
    }
    if ((line.includes("72.73%") || line.includes("48/66")) && !/exploratory|union/i.test(line)) {
      problems.push(
        `${loc} cites 48/66 (72.73%) without disclosing that it is an exploratory 2-run best-of union`,
      );
    }
    if (/\|\s*\*\*138\.6[×x]/.test(line)) {
      problems.push(
        `${loc} uses 138.6× as a bold table headline; TrajectDB headline must be 1.94× per-query median`,
      );
    }
    if (
      line.includes("SWE-bench Pro V2") &&
      (line.includes("34/36") || line.includes("94.44%")) &&
      !/\b(?:prior|earlier|Stratified-36|Strat-36)\b/i.test(line)
    ) {
      problems.push(
        `${loc} cites superseded SWE-bench Pro V2 34/36 (94.44%) cohort without a prior/Stratified-36 label`,
      );
    }
  });
  return problems;
}

export function checkLandingPageParity({ landingPageDir, claims, rawBytes }) {
  const problems = [];
  const surfacesChecked = [];
  const diffRows = [];

  if (!landingPageDir || !existsSync(landingPageDir)) {
    return {
      problems: [`Landing-page directory not found: ${landingPageDir ?? "<unset>"}`],
      surfacesChecked,
      benchmarksVerified: 0,
      diffRows,
    };
  }

  const canonicalSha256 = computeClaimsSha256(rawBytes);
  const readSurface = (relPath) => {
    const absPath = path.join(landingPageDir, relPath);
    if (!existsSync(absPath)) {
      problems.push(`landing-page is missing required benchmark surface: ${relPath}`);
      return null;
    }
    surfacesChecked.push(relPath);
    return readFileSync(absPath, "utf8");
  };

  // 1. Canonical fixture byte-for-byte & SHA-256 parity
  const fixtureRel = "tests/fixtures/omega-benchmark-claims.json";
  const fixtureAbs = path.join(landingPageDir, fixtureRel);
  if (!existsSync(fixtureAbs)) {
    problems.push(`landing-page is missing canonical fixture: ${fixtureRel}`);
  } else {
    surfacesChecked.push(fixtureRel);
    const fixtureBytes = readFileSync(fixtureAbs);
    const fixtureSha256 = computeClaimsSha256(fixtureBytes);
    if (fixtureSha256 !== canonicalSha256 || !Buffer.from(rawBytes).equals(fixtureBytes)) {
      problems.push(
        `Cross-repo SHA-256 mismatch: release/benchmark-claims.json (${canonicalSha256}) !== landing-page/${fixtureRel} (${fixtureSha256})`,
      );
    }
  }

  // 2. src/data/benchmarks-manifest.json
  const manifestText = readSurface("src/data/benchmarks-manifest.json");
  let manifest = null;
  if (manifestText !== null) {
    try {
      manifest = JSON.parse(manifestText);
    } catch (err) {
      problems.push(
        `landing-page/src/data/benchmarks-manifest.json is invalid JSON: ${err.message}`,
      );
    }
  }
  if (manifest) {
    if (manifest.sourceOmegaClaimsSha256 !== canonicalSha256) {
      problems.push(
        `landing-page/src/data/benchmarks-manifest.json sourceOmegaClaimsSha256 (${manifest.sourceOmegaClaimsSha256}) !== canonical SHA-256 (${canonicalSha256})`,
      );
    }
    for (const [key, ref] of Object.entries(manifest.evidenceReceipts ?? {})) {
      const match = /^([^#\s]+)#sha256=([0-9a-f]{64})$/.exec(String(ref ?? ""));
      if (!match) {
        problems.push(
          `landing-page/src/data/benchmarks-manifest.json evidenceReceipts.${key} must carry #sha256=<64-hex> (got "${ref}")`,
        );
        continue;
      }
      const receiptAbs = path.join(landingPageDir, match[1]);
      if (!existsSync(receiptAbs)) {
        problems.push(
          `landing-page/src/data/benchmarks-manifest.json evidenceReceipts.${key} target missing: ${match[1]}`,
        );
      } else {
        const actualReceiptSha = computeClaimsSha256(readFileSync(receiptAbs));
        if (actualReceiptSha !== match[2]) {
          problems.push(
            `landing-page/src/data/benchmarks-manifest.json evidenceReceipts.${key} SHA-256 mismatch (${actualReceiptSha} !== ${match[2]})`,
          );
        }
      }
    }
  }

  // 3. src/components/product/omega-r2/words.ts
  const omegaWordsText = readSurface("src/components/product/omega-r2/words.ts");
  const scoreboardRows = omegaWordsText !== null ? extractScoreboardRows(omegaWordsText) : null;
  if (omegaWordsText !== null && !scoreboardRows) {
    problems.push(
      "landing-page/src/components/product/omega-r2/words.ts: could not parse sotaScoreboard.rows",
    );
  }

  // 4. src/components/product/omega-r2/memory/words.ts
  const memoryWordsText = readSurface("src/components/product/omega-r2/memory/words.ts");
  const memoryCards = memoryWordsText !== null ? extractMemoryProofCards(memoryWordsText) : null;
  const textMemoryCard = memoryCards?.find(
    (c) => typeof c.tag === "string" && c.tag.includes("Text Memory"),
  );
  if (memoryWordsText !== null && !textMemoryCard) {
    problems.push(
      "landing-page/src/components/product/omega-r2/memory/words.ts: missing Text Memory proof card",
    );
  } else if (textMemoryCard) {
    const memCombined = `${textMemoryCard.headline ?? ""}\n${textMemoryCard.body ?? ""}\n${textMemoryCard.note ?? ""}`;
    if (!memCombined.includes("reconstructive: true")) {
      problems.push(
        "landing-page/src/components/product/omega-r2/memory/words.ts Text Memory card must disclose reconstructive: true",
      );
    }
  }

  // 5. src/pages/papers/index.astro
  const papersText = readSurface("src/pages/papers/index.astro");
  const flagshipHighlights = papersText !== null ? extractFlagshipHighlights(papersText) : null;
  if (papersText !== null && flagshipHighlights === null) {
    problems.push(
      "landing-page/src/pages/papers/index.astro: could not locate Flagship Technical Report highlights",
    );
  }

  // 6. src/content/blog/omega-benchmarks-methodology-configs-and-caveats.mdx
  const methodologyText = readSurface(
    "src/content/blog/omega-benchmarks-methodology-configs-and-caveats.mdx",
  );

  // Per-benchmark parity across all structured & prose surfaces
  const suitesById = new Map((manifest?.suites ?? []).map((s) => [s.id, s]));
  let benchmarksVerified = 0;

  for (const entry of claims.benchmarks ?? []) {
    if (!entry || typeof entry !== "object") continue;
    benchmarksVerified += 1;
    const entryMismatches = [];

    // 2a. Manifest suite parity (headline, counts, model, numeric percentage & ratio)
    if (manifest) {
      const suiteId = MANIFEST_SUITE_BY_CLAIM_ID[entry.id];
      if (!suiteId) {
        entryMismatches.push(`unmapped claim id "${entry.id}" in MANIFEST_SUITE_BY_CLAIM_ID`);
      } else {
        const suite = suitesById.get(suiteId);
        if (!suite) {
          entryMismatches.push(`benchmarks-manifest.json missing suite "${suiteId}"`);
        } else {
          const suiteText = `${suite.benchmark ?? ""}\n${suite.score ?? ""}\n${suite.disclosure ?? ""}`;
          if (!String(suite.score ?? "").includes(entry.headline)) {
            entryMismatches.push(
              `benchmarks-manifest.json suite "${suiteId}" score missing headline ${entry.headline} (score="${suite.score}")`,
            );
          }
          if (entry.counts && !suiteText.includes(entry.counts)) {
            entryMismatches.push(
              `benchmarks-manifest.json suite "${suiteId}" missing counts ${entry.counts} (score="${suite.score}")`,
            );
          }
          if (suite.model && suite.model !== entry.model) {
            entryMismatches.push(
              `benchmarks-manifest.json suite "${suiteId}" model "${suite.model}" !== canonical "${entry.model}"`,
            );
          }
          const pctMatch = /^(\d+(?:\.\d+)?)%$/.exec(entry.headline);
          if (pctMatch && typeof suite.percentage === "number") {
            const expectedPct = Number(pctMatch[1]);
            if (Math.abs(suite.percentage - expectedPct) > 1e-9) {
              entryMismatches.push(
                `benchmarks-manifest.json suite "${suiteId}" percentage ${suite.percentage} !== canonical ${expectedPct}`,
              );
            }
          }
          const ratioMatch = /^(\d+)\/(\d+)$/.exec(entry.counts ?? "");
          if (
            ratioMatch &&
            typeof suite.numerator === "number" &&
            typeof suite.denominator === "number"
          ) {
            const expectedNum = Number(ratioMatch[1]);
            const expectedDen = Number(ratioMatch[2]);
            if (suite.numerator !== expectedNum || suite.denominator !== expectedDen) {
              entryMismatches.push(
                `benchmarks-manifest.json suite "${suiteId}" ratio ${suite.numerator}/${suite.denominator} !== canonical ${entry.counts}`,
              );
            }
          }
        }
      }
    }

    // 3a. Omega product scoreboard row parity
    if (scoreboardRows) {
      const rowPattern = SCOREBOARD_MATCH_BY_CLAIM_ID[entry.id];
      if (!rowPattern) {
        entryMismatches.push(`unmapped claim id "${entry.id}" in SCOREBOARD_MATCH_BY_CLAIM_ID`);
      } else {
        const row = scoreboardRows.find(
          (r) => typeof r.benchmark === "string" && rowPattern.test(r.benchmark),
        );
        if (!row) {
          entryMismatches.push(
            `omega-r2/words.ts sotaScoreboard missing row matching ${rowPattern}`,
          );
        } else {
          const rowText = `${row.benchmark ?? ""}\n${row.result ?? ""}\n${row.protocol ?? ""}`;
          if (!String(row.result ?? "").includes(entry.headline)) {
            entryMismatches.push(
              `omega-r2/words.ts row "${row.benchmark}" result missing headline ${entry.headline} (result="${row.result}")`,
            );
          }
          if (entry.counts && !rowText.includes(entry.counts)) {
            entryMismatches.push(
              `omega-r2/words.ts row "${row.benchmark}" missing counts ${entry.counts} (result="${row.result}")`,
            );
          }
          if (
            entry.id === "trajectdb-parity" &&
            typeof row.result === "string" &&
            /138\.6/.test(row.result)
          ) {
            entryMismatches.push(
              `omega-r2/words.ts TrajectDB row headlines 138.6× instead of 1.94× per-query median`,
            );
          }
        }
      }
    }

    // 4a. Text Memory card parity for opt-in Omega Memory entries
    if (textMemoryCard && entry.scope === "oss-omega-memory-opt-in") {
      const memText = `${textMemoryCard.headline ?? ""}\n${textMemoryCard.body ?? ""}`;
      if (!String(textMemoryCard.headline ?? "").includes(entry.headline)) {
        entryMismatches.push(
          `omega-r2/memory/words.ts Text Memory card headline missing headline ${entry.headline}`,
        );
      }
      if (entry.counts && !memText.includes(entry.counts)) {
        entryMismatches.push(
          `omega-r2/memory/words.ts Text Memory card missing counts ${entry.counts}`,
        );
      }
    }

    // 5a. Papers index Flagship Technical Report highlights parity
    if (flagshipHighlights !== null) {
      if (!flagshipHighlights.includes(entry.headline)) {
        entryMismatches.push(
          `papers/index.astro Flagship Technical Report highlights missing headline ${entry.headline}`,
        );
      }
      if (entry.counts && !flagshipHighlights.includes(entry.counts)) {
        entryMismatches.push(
          `papers/index.astro Flagship Technical Report highlights missing counts ${entry.counts}`,
        );
      }
    }

    // 6a. Methodology post parity
    if (methodologyText !== null) {
      if (!methodologyText.includes(entry.headline)) {
        entryMismatches.push(
          `omega-benchmarks-methodology-configs-and-caveats.mdx missing headline ${entry.headline}`,
        );
      }
      if (entry.counts && !methodologyText.includes(entry.counts)) {
        entryMismatches.push(
          `omega-benchmarks-methodology-configs-and-caveats.mdx missing counts ${entry.counts}`,
        );
      }
    }

    for (const msg of entryMismatches) {
      problems.push(`[${entry.id}] ${msg}`);
    }
    diffRows.push({
      id: entry.id,
      name: entry.name,
      headline: entry.headline,
      counts: entry.counts,
      status: entryMismatches.length === 0 ? "MATCH" : "DRIFT",
      mismatches: entryMismatches,
    });
  }

  // Scoreboard policy checks (TB 2.0 balanced comparison + Aider wording)
  if (scoreboardRows) {
    const tb20Row = scoreboardRows.find(
      (r) => typeof r.benchmark === "string" && /Terminal-Bench 2\.0/.test(r.benchmark),
    );
    if (tb20Row) {
      for (const token of ["+12.36 pp", "p = 0.0127", "+8.99 pp NS", "66/89", "67/89"]) {
        if (!String(tb20Row.protocol ?? "").includes(token)) {
          problems.push(
            `landing-page/src/components/product/omega-r2/words.ts TB 2.0 row missing balanced comparison token "${token}"`,
          );
        }
      }
    }
    const aiderRow = scoreboardRows.find(
      (r) => typeof r.benchmark === "string" && /Aider Polyglot-225/.test(r.benchmark),
    );
    if (aiderRow && /zero-hidden-test\s+RSI\b/i.test(String(aiderRow.protocol ?? ""))) {
      problems.push(
        "landing-page/src/components/product/omega-r2/words.ts Aider Polyglot-225 row uses overstated 'zero-hidden-test RSI'",
      );
    }
  }

  // Cross-page disclosure sweep across Omega words, papers, methodology, research monographs, explorers, and llms-footer
  if (omegaWordsText !== null) {
    problems.push(
      ...checkCrossPageDisclosures("src/components/product/omega-r2/words.ts", omegaWordsText),
    );
  }
  if (papersText !== null) {
    problems.push(...checkCrossPageDisclosures("src/pages/papers/index.astro", papersText));
  }
  if (methodologyText !== null) {
    problems.push(
      ...checkCrossPageDisclosures(
        "src/content/blog/omega-benchmarks-methodology-configs-and-caveats.mdx",
        methodologyText,
      ),
    );
  }
  for (const relPath of CROSS_PAGE_DISCLOSURE_FILES) {
    const content = readSurface(relPath);
    if (content !== null) {
      problems.push(...checkCrossPageDisclosures(relPath, content));
    }
  }

  return {
    problems,
    surfacesChecked,
    benchmarksVerified,
    diffRows,
  };
}

export function checkBenchmarkClaims({
  readmeText,
  reproduceText = null,
  memoryBenchmarksText = null,
  claims,
  rawBytes = null,
  expectedSha256 = null,
  peerRawBytes = null,
  peerLabel = "peer benchmark-claims fixture",
}) {
  const problems = [];

  if (claims && typeof claims === "object" && claims.schemaVersion !== undefined) {
    problems.push(...validateClaimsSchema(claims));
  }

  if (rawBytes !== null && expectedSha256 !== null) {
    const actualSha256 = computeClaimsSha256(rawBytes);
    if (!SHA256_RE.test(expectedSha256)) {
      problems.push(
        `release/benchmark-claims.sha256 must contain a 64-hex SHA-256 digest (got "${expectedSha256}")`,
      );
    } else if (actualSha256 !== expectedSha256) {
      problems.push(
        `release/benchmark-claims.json SHA-256 (${actualSha256}) does not match release/benchmark-claims.sha256 (${expectedSha256})`,
      );
    }
  }

  if (rawBytes !== null && peerRawBytes !== null) {
    const canonicalSha256 = computeClaimsSha256(rawBytes);
    const peerSha256 = computeClaimsSha256(peerRawBytes);
    if (
      canonicalSha256 !== peerSha256 ||
      !Buffer.from(rawBytes).equals(Buffer.from(peerRawBytes))
    ) {
      problems.push(
        `Cross-repo SHA-256 mismatch: release/benchmark-claims.json (${canonicalSha256}) !== ${peerLabel} (${peerSha256})`,
      );
    }
  }

  const readmeLines = readmeText.split(/\r?\n/u);
  for (const entry of claims.benchmarks ?? []) {
    if (!entry || typeof entry !== "object") continue;
    if (typeof entry.headline === "string" && !readmeText.includes(entry.headline)) {
      problems.push(
        `README.md is missing headline figure ${entry.headline} for ${entry.name} (${entry.id})`,
      );
    }
    if (entry.counts && !readmeText.includes(entry.counts)) {
      problems.push(
        `README.md is missing sample count ${entry.counts} for ${entry.name} (${entry.id})`,
      );
    }
    if (typeof entry.name === "string" && typeof entry.headline === "string") {
      const baseName = entry.name.replace(/\s*\([^)]*\)\s*$/, "");
      const hasMatchingRow = readmeLines.some(
        (line) =>
          line.includes(baseName) &&
          line.includes(entry.headline) &&
          (!entry.counts || line.includes(entry.counts)),
      );
      if (!hasMatchingRow) {
        problems.push(
          `README.md has no single row/entry pairing "${baseName}" with headline ${entry.headline}${entry.counts ? ` and counts ${entry.counts}` : ""} (${entry.id})`,
        );
      }
    }
    // Reject any adjacent percentage drift paired with this benchmark's canonical N/D counts
    if (/^\d+(?:\.\d+)?%$/.test(entry.headline ?? "") && /^\d+\/\d+$/.test(entry.counts ?? "")) {
      const escapedCounts = entry.counts.replace(
        /[.*+?^$()|[\]\\]/g,
        "\\    // A superseded figure named in the cohort as",
      );
      const adjBefore = new RegExp(
        `(\\d+(?:\\.\\d+)?%)\\*{0,2}\\s*(?:\\(\`?|=\\s*\`?|\`?)${escapedCounts}`,
        "g",
      );
      const adjAfter = new RegExp(
        `${escapedCounts}\`?\\s*(?:\\(\\*{0,2}|=\\s*\\*{0,2})(\\d+(?:\\.\\d+)?%)`,
        "g",
      );
      readmeLines.forEach((line, i) => {
        for (const m of line.matchAll(adjBefore)) {
          if (m[1] !== entry.headline) {
            problems.push(
              `README.md:${i + 1} has drifted percentage ${m[1]} next to ${entry.name} counts ${entry.counts} (expected ${entry.headline})`,
            );
          }
        }
        for (const m of line.matchAll(adjAfter)) {
          if (m[1] !== entry.headline) {
            problems.push(
              `README.md:${i + 1} has drifted percentage ${m[1]} next to ${entry.name} counts ${entry.counts} (expected ${entry.headline})`,
            );
          }
        }
      });
    }
    // A superseded figure named in the cohort as "prior ...: X/Y = Z%" must be labelled "prior"
    // on every README line that repeats it next to the benchmark name.
    for (const [, priorCounts] of (entry.cohort ?? "").matchAll(
      /\bprior\b[^;)]*?(\d+\/\d+)\s*=\s*\d+(?:\.\d+)?%/gi,
    )) {
      readmeLines.forEach((line, i) => {
        if (line.includes(entry.name) && line.includes(priorCounts) && !/\bprior\b/i.test(line)) {
          problems.push(
            `README.md:${i + 1} shows superseded ${entry.name} figure ${priorCounts} without a "prior" cohort label`,
          );
        }
      });
    }
  }

  // Terminal-Bench 4.1 43/66 is a dual-family single-run multi-model result and must never be labelled
  // pure single-model or attributed to a single lead model with '-led' / 'led by'.
  readmeLines.forEach((line, i) => {
    const mentionsTb41 =
      line.includes("Terminal-Bench 4.1") ||
      (line.includes("TB 4.1") && (line.includes("v60-k1") || line.includes("43/66")));
    if (mentionsTb41) {
      if (
        /(?:pure\s+(?:single-model|claude-opus-5-5)|(?<!not a single-run or )(?<!not single-run or )single-model)/i.test(
          line,
        )
      ) {
        problems.push(
          `README.md:${i + 1} labels Terminal-Bench 4.1 as single-model/pure; 43/66 is a dual-family multi-model run`,
        );
      }
      if (/(?:`?-led\b|\bled\s+by\b)/i.test(line)) {
        problems.push(
          `README.md:${i + 1} uses single-model '-led' attribution on Terminal-Bench 4.1; credit dual-family gpt-6.2-astra + claude-opus-5-5`,
        );
      }
    }
    if (line.includes("Aider Polyglot-225") && /zero-hidden-test\s+RSI\b/i.test(line)) {
      problems.push(
        `README.md:${i + 1} uses overstated "zero-hidden-test RSI" on Aider Polyglot-225 (+1 task NS lift); describe as an evolutionary run vs matched 212/225 seed`,
      );
    }
  });

  // bench/REPRODUCE.md must not attribute Terminal-Bench 4.1 to a pure/locked single model
  // or '-led' / 'led by' labels.
  if (typeof reproduceText === "string") {
    const reproduceLines = reproduceText.split(/\r?\n/u);
    reproduceLines.forEach((line, i) => {
      const mentionsTb41 =
        line.includes("Terminal-Bench 4.1") ||
        (line.includes("TB 4.1") && (line.includes("v60-k1") || line.includes("43/66")));
      if (!mentionsTb41) return;
      const hasSingleModelDisclaimer =
        /\bnot\s+(?:a\s+)?(?:single-run\s+or\s+)?single-model\b/i.test(line) ||
        /\bexample\s+(?:single-model|config)/i.test(line) ||
        /\bmay\s+score\s+differently\b/i.test(line);
      if (
        /(?:pure\s+(?:single-model|claude-opus-5-5)|locked\s+single\s+model)/i.test(line) ||
        (/single-model/i.test(line) && !hasSingleModelDisclaimer)
      ) {
        problems.push(
          `bench/REPRODUCE.md:${i + 1} labels Terminal-Bench 4.1 as single-model/pure; 43/66 is a dual-family multi-model run`,
        );
      }
      if (/(?:`?-led\b|\bled\s+by\b)/i.test(line)) {
        problems.push(
          `bench/REPRODUCE.md:${i + 1} uses single-model '-led' attribution on Terminal-Bench 4.1; credit dual-family gpt-6.2-astra + claude-opus-5-5`,
        );
      }
    });
  }

  problems.push(...checkOmegaDocs({ memoryBenchmarksText }));

  // TrajectDB must headline 1.94× per-query median, never 138.6× Cold P95 in a table headline or Why Omega section.
  if (/\|\s*\*\*138\.6×/.test(readmeText)) {
    problems.push(
      "README.md still uses 138.6× as a bold table headline; headline must be 1.94× per-query median with 138.6× in the needle-query footnote",
    );
  }
  const whyStart = readmeText.indexOf("## Why always Omega");
  if (whyStart !== -1) {
    const nextHeading = readmeText.indexOf("\n## ", whyStart + 1);
    const whySection =
      nextHeading === -1 ? readmeText.slice(whyStart) : readmeText.slice(whyStart, nextHeading);
    if (whySection.includes("138.6×") || whySection.includes("138.6x")) {
      problems.push(
        "README.md Why always Omega section must not repeat the 138.6× needle-query tail",
      );
    }
    if (/ultimate framework/i.test(whySection)) {
      problems.push(
        "README.md Why always Omega section should keep a measured tone (avoid 'ultimate framework')",
      );
    }
  }
  return problems;
}

export function parseCliArgs(argv, env = process.env) {
  let repoRoot = DEFAULT_REPO_ROOT;
  let peerPath = env.BENCHMARK_CLAIMS_PEER_PATH || null;
  let landingPageDir = env.BENCHMARK_CLAIMS_LANDING_PAGE_DIR || null;
  let checkSiblingPeer = false;
  let requireLandingPage = env.BENCHMARK_CLAIMS_REQUIRE_LANDING_PAGE === "1";
  let diffReportPath = null;
  let jsonOutput = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--repo-root" && argv[i + 1]) {
      repoRoot = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg === "--peer" && argv[i + 1]) {
      peerPath = argv[i + 1];
      i += 1;
    } else if (arg === "--check-peer") {
      checkSiblingPeer = true;
    } else if (arg === "--landing-page-dir" && argv[i + 1]) {
      landingPageDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg === "--require-landing-page") {
      requireLandingPage = true;
    } else if (arg === "--diff-report" && argv[i + 1]) {
      diffReportPath = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg === "--json") {
      jsonOutput = true;
    }
  }

  if (!peerPath && checkSiblingPeer) {
    peerPath = path.resolve(repoRoot, "../landing-page/tests/fixtures/omega-benchmark-claims.json");
  }
  if (!landingPageDir && requireLandingPage) {
    const siblingLanding = path.resolve(repoRoot, "../landing-page");
    landingPageDir = siblingLanding;
  }

  return {
    repoRoot,
    peerPath,
    landingPageDir,
    requireLandingPage,
    diffReportPath,
    jsonOutput,
  };
}

function main() {
  const { repoRoot, peerPath, landingPageDir, diffReportPath, jsonOutput } = parseCliArgs(
    process.argv.slice(2),
  );
  const claimsPath = path.join(repoRoot, CLAIMS_REL_PATH);
  const lockPath = path.join(repoRoot, LOCK_REL_PATH);
  const rawBytes = readFileSync(claimsPath);
  const claims = JSON.parse(rawBytes.toString("utf8"));
  const readmeText = readFileSync(path.join(repoRoot, "README.md"), "utf8");
  const reproducePath = path.join(repoRoot, "bench/REPRODUCE.md");
  const reproduceText = existsSync(reproducePath) ? readFileSync(reproducePath, "utf8") : null;
  const memoryBenchPath = path.join(repoRoot, "docs/public-docs/memory/benchmarks.md");
  const memoryBenchmarksText = existsSync(memoryBenchPath)
    ? readFileSync(memoryBenchPath, "utf8")
    : null;

  const problems = [];
  let expectedSha256 = null;
  if (!existsSync(lockPath)) {
    problems.push(`Missing SHA-256 parity lockfile: ${LOCK_REL_PATH}`);
  } else {
    const parsedLock = parseSha256Lock(readFileSync(lockPath, "utf8"));
    if (!parsedLock) {
      problems.push(`Malformed SHA-256 parity lockfile: ${LOCK_REL_PATH}`);
    } else {
      expectedSha256 = parsedLock.sha256;
      if (parsedLock.target && parsedLock.target !== CLAIMS_REL_PATH) {
        problems.push(
          `${LOCK_REL_PATH} target must be ${CLAIMS_REL_PATH} (got "${parsedLock.target}")`,
        );
      }
    }
  }

  let peerRawBytes = null;
  if (peerPath) {
    if (!existsSync(peerPath)) {
      problems.push(`Cross-repo peer benchmark-claims file not found: ${peerPath}`);
    } else {
      peerRawBytes = readFileSync(peerPath);
    }
  }

  problems.push(
    ...checkBenchmarkClaims({
      readmeText,
      reproduceText,
      memoryBenchmarksText,
      claims,
      rawBytes,
      expectedSha256,
      peerRawBytes,
      peerLabel: peerPath ?? "peer benchmark-claims fixture",
    }),
  );

  let landingResult = null;
  if (landingPageDir) {
    landingResult = checkLandingPageParity({
      landingPageDir,
      claims,
      rawBytes,
    });
    problems.push(...landingResult.problems);
  }

  const sha256 = computeClaimsSha256(rawBytes);
  const report = {
    status: problems.length === 0 ? "PASS" : "FAIL",
    canonicalPath: CLAIMS_REL_PATH,
    canonicalSha256: sha256,
    benchmarksChecked: (claims.benchmarks ?? []).length,
    peerChecked: Boolean(peerPath),
    landingPageChecked: Boolean(landingPageDir),
    landingPageSurfaces: landingResult?.surfacesChecked ?? [],
    diffRows: landingResult?.diffRows ?? [],
    mismatches: problems.length,
    problems,
  };

  if (diffReportPath) {
    mkdirSync(path.dirname(diffReportPath), { recursive: true });
    writeFileSync(diffReportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }

  if (jsonOutput) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  }

  if (problems.length > 0) {
    for (const p of problems) process.stderr.write(`benchmark-claims: FAIL: ${p}\n`);
    process.exit(1);
  }

  if (!jsonOutput) {
    const peerSuffix = peerRawBytes ? "; peer=MATCH" : "";
    const landingSuffix = landingResult
      ? `; landing-page=MATCH (${landingResult.surfacesChecked.length} surfaces, 0 mismatches)`
      : "";
    process.stdout.write(
      `benchmark-claims: PASS (${claims.benchmarks.length} headline benchmarks verified against README.md; sha256=${sha256}${peerSuffix}${landingSuffix})\n`,
    );
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
