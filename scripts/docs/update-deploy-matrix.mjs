#!/usr/bin/env node
/**
 * Generate or verify the `Deployment-verified (live)` column and the
 * `## Runnable deploy starters` table in
 * `docs/public-docs/deploy/frameworks/index.md` from
 * `docs/public-docs/deploy/frameworks/matrix-results.json`.
 *
 * Usage:
 *   node scripts/docs/update-deploy-matrix.mjs          # update index.md in place
 *   node scripts/docs/update-deploy-matrix.mjs --check  # exit 1 if index.md drifts
 */

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, "..", "..");
export const MATRIX_RESULTS_PATH = path.join(
  REPO_ROOT,
  "docs",
  "public-docs",
  "deploy",
  "frameworks",
  "matrix-results.json",
);
export const FRAMEWORKS_INDEX_PATH = path.join(
  REPO_ROOT,
  "docs",
  "public-docs",
  "deploy",
  "frameworks",
  "index.md",
);

export function renderStartersTable(matrix) {
  const starters = Array.isArray(matrix.starters) ? matrix.starters : [];
  const rows = [
    "| Starter | Framework | Directory | Secret forwarded | Starter harness | Deployment-verified (live) |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const s of starters) {
    const secrets = (s.requiredSecrets ?? []).map((name) => `\`--secret ${name}\``).join(", ") || "None";
    rows.push(
      `| \`${s.id}\` | ${s.name} | \`${s.starterDir}\` | ${secrets} | ${s.starterStatus} | ${s.liveStatus} |`,
    );
  }
  return rows;
}

export function renderFrameworksTableWithLiveColumn(markdown, matrix) {
  const byName = new Map((matrix.frameworks ?? []).map((entry) => [entry.name, entry]));
  const lines = markdown.split("\n");
  const headerIdx = lines.findIndex((line) =>
    line.startsWith("| Framework | Verification status | State tier |"),
  );
  if (headerIdx === -1) {
    throw new Error("Could not find the Frameworks markdown table header in frameworks/index.md");
  }

  const out = [...lines];
  out[headerIdx] =
    "| Framework | Verification status | State tier | Deployment-verified (live) | Verified scope |";
  out[headerIdx + 1] = "| --- | --- | --- | --- | --- |";

  for (let i = headerIdx + 2; i < out.length; i += 1) {
    const line = out[i];
    if (!line.startsWith("|")) break;
    const rawCells = line
      .split("|")
      .slice(1, -1)
      .map((c) => c.trim());
    if (rawCells.length === 4) {
      const [framework, status, stateTier, scope] = rawCells;
      const entry = byName.get(framework);
      if (!entry) {
        throw new Error(
          `Framework row '${framework}' in index.md is missing from matrix-results.json`,
        );
      }
      out[i] = `| ${framework} | ${status} | ${stateTier} | ${entry.liveStatus} | ${scope} |`;
    } else if (rawCells.length === 5) {
      const [framework, status, stateTier, _oldLive, scope] = rawCells;
      const entry = byName.get(framework);
      if (!entry) {
        throw new Error(
          `Framework row '${framework}' in index.md is missing from matrix-results.json`,
        );
      }
      out[i] = `| ${framework} | ${status} | ${stateTier} | ${entry.liveStatus} | ${scope} |`;
    } else {
      throw new Error(`Unexpected table column count (${rawCells.length}) at line ${i + 1}`);
    }
  }

  const starterHeaderIdx = out.findIndex((line) =>
    line.startsWith("| Starter | Framework | Directory | Secret forwarded |"),
  );
  if (starterHeaderIdx !== -1 && Array.isArray(matrix.starters) && matrix.starters.length > 0) {
    let endIdx = starterHeaderIdx;
    while (endIdx < out.length && out[endIdx].startsWith("|")) {
      endIdx += 1;
    }
    const rendered = renderStartersTable(matrix);
    out.splice(starterHeaderIdx, endIdx - starterHeaderIdx, ...rendered);
  }

  return out.join("\n");
}

export function runUpdateDeployMatrix(
  argv = process.argv.slice(2),
  paths = { matrixPath: MATRIX_RESULTS_PATH, indexPath: FRAMEWORKS_INDEX_PATH },
) {
  const checkOnly = argv.includes("--check");
  const matrix = JSON.parse(readFileSync(paths.matrixPath, "utf8"));
  const current = readFileSync(paths.indexPath, "utf8");
  const updated = renderFrameworksTableWithLiveColumn(current, matrix);
  if (checkOnly) {
    if (updated !== current) {
      return {
        ok: false,
        changed: true,
        message:
          "docs/public-docs/deploy/frameworks/index.md deploy-matrix tables are out of sync with matrix-results.json. Run node scripts/docs/update-deploy-matrix.mjs.",
      };
    }
    return { ok: true, changed: false, message: "deploy-matrix docs check passed" };
  }
  if (updated !== current) {
    writeFileSync(paths.indexPath, updated, "utf8");
  }
  return {
    ok: true,
    changed: updated !== current,
    message: "updated docs/public-docs/deploy/frameworks/index.md",
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const res = runUpdateDeployMatrix();
  if (!res.ok) {
    process.stderr.write(`${res.message}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(`${res.message}\n`);
  }
}
