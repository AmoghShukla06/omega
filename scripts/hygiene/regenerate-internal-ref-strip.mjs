#!/usr/bin/env node
/**
 * Complete mechanical regeneration recipe for stripping internal tracker references:
 *   1. Strip tracker ids and rename tracker-named paths (`strip-internal-refs.mjs --write`)
 *   2. Format newly renamed/modified JS/TS files (`node scripts/format.mjs`)
 *   3. Sync `packages/core/src/c26-onekey-replay-gate-census.test.ts` SHA-256 digests
 *   4. Heal doc citations (`heal-citations.mjs --fix`) and update `docs/citations.lock/`
 *   5. Re-fingerprint renamed `gitleaks` entries in `scripts/ci/security/baseline.json`
 *
 * Usage:
 *   node scripts/hygiene/regenerate-internal-ref-strip.mjs [--root <dir>] [--base <git-ref>] [--tools <dir>] [--skip-citations]
 *
 * After committing the mechanical output, verify the committed tree with:
 *   node scripts/ci/security/scan.mjs --tool gitleaks --mode tree --tools <dir> --out /tmp/gl-scan.json
 *   node scripts/ci/security/gate.mjs --findings /tmp/gl-scan.json
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fingerprintOf } from "../ci/security/fingerprint.mjs";
import { planPathRenames, runStripInternalRefs } from "./strip-internal-refs.mjs";

const sha256Buffer = (buf) => createHash("sha256").update(buf).digest("hex");
const sha256Text = (text) => createHash("sha256").update(text, "utf8").digest("hex");

function runNode(scriptRelPath, args, cwd) {
  const result = spawnSync(process.execPath, [resolve(cwd, scriptRelPath), ...args], {
    cwd,
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    throw new Error(
      `step failed (${scriptRelPath} ${args.join(" ")}): exit ${result.status ?? result.error?.message}`,
    );
  }
}

/** Enumerate tracked paths at a git ref (e.g. `origin/main`) to recover deterministic pre-format renames. */
export function listTrackedFilesAtRef(repositoryRoot, gitRef) {
  const stdout = execFileSync("git", ["ls-tree", "-r", "-z", "--name-only", gitRef], {
    cwd: repositoryRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout.split("\0").filter((entry) => entry.length > 0);
}

/**
 * Sync SHA-256 file digests in `packages/core/src/c26-onekey-replay-gate-census.test.ts` after
 * mechanical content edits/renames/formatting (0 AST changes).
 */
export function refreshC26CensusDigests(repositoryRoot) {
  const censusRel = "packages/core/src/c26-onekey-replay-gate-census.test.ts";
  const censusPath = resolve(repositoryRoot, censusRel);
  if (!existsSync(censusPath)) return { updatedCount: 0, updatedPaths: [] };

  const original = readFileSync(censusPath, "utf8");
  const updatedPaths = [];
  const entryRe = /\{"path":"([^"]+)","sha256":"([0-9a-f]{64})"/g;
  const next = original.replace(entryRe, (full, relPath, oldDigest) => {
    const abs = resolve(repositoryRoot, relPath);
    if (!existsSync(abs)) return full;
    const digest = sha256Buffer(readFileSync(abs));
    if (digest === oldDigest) return full;
    updatedPaths.push(relPath);
    return `{"path":"${relPath}","sha256":"${digest}"`;
  });

  if (next !== original) {
    writeFileSync(censusPath, next, "utf8");
  }
  return { updatedCount: updatedPaths.length, updatedPaths };
}

function ensureGitleaksBin(repositoryRoot, toolsDir) {
  const targetDir = toolsDir
    ? resolve(toolsDir)
    : mkdtempSync(join(tmpdir(), "omega-hygiene-tools-"));
  const ownTemp = !toolsDir;
  const manifestPath = join(targetDir, "tools.json");
  if (!existsSync(manifestPath)) {
    runNode(
      "scripts/ci/security/install.mjs",
      ["--tools", targetDir, "--only", "gitleaks"],
      repositoryRoot,
    );
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const gitleaksBin = manifest?.paths?.gitleaks;
  if (typeof gitleaksBin !== "string" || !existsSync(gitleaksBin)) {
    throw new Error(`gitleaks binary missing from ${manifestPath}`);
  }
  return {
    gitleaksBin,
    cleanup: () => {
      if (ownTemp) rmSync(targetDir, { recursive: true, force: true });
    },
  };
}

/**
 * Re-fingerprint `gitleaks` entries in `scripts/ci/security/baseline.json` for files renamed by
 * `strip-internal-refs.mjs` using exact `sha256(rule:file:sha256(secret))` 1-to-1 matching.
 */
export function reFingerprintGitleaksBaseline({
  repositoryRoot,
  renames,
  gitleaksBin,
  baselinePath = resolve(repositoryRoot, "scripts/ci/security/baseline.json"),
  configPath = resolve(repositoryRoot, "scripts/ci/security/gitleaks.toml"),
  write = true,
}) {
  if (!existsSync(baselinePath) || renames.size === 0) {
    return { updatedCount: 0, updates: [] };
  }

  const baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
  const entries = Array.isArray(baseline.entries) ? baseline.entries : [];
  const affectedPairs = [];
  for (const [oldPath, newPath] of renames.entries()) {
    const hasMatch = entries.some(
      (entry) => entry.tool === "gitleaks" && (entry.file === oldPath || entry.file === newPath),
    );
    if (hasMatch && existsSync(resolve(repositoryRoot, newPath))) {
      affectedPairs.push([oldPath, newPath]);
    }
  }
  if (affectedPairs.length === 0) {
    return { updatedCount: 0, updates: [] };
  }

  const updates = [];
  const scratch = mkdtempSync(join(tmpdir(), "omega-gl-refp-"));
  try {
    for (const [oldPath, newPath] of affectedPairs) {
      const scanDir = mkdtempSync(join(scratch, "file-"));
      const dest = join(scanDir, newPath);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(resolve(repositoryRoot, newPath), dest);

      const res = spawnSync(
        gitleaksBin,
        [
          "detect",
          "--no-git",
          "--no-banner",
          "--ignore-gitleaks-allow",
          "--config",
          configPath,
          "--source",
          scanDir,
          "--report-format",
          "json",
          "--report-path",
          "-",
        ],
        { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, windowsHide: true },
      );
      if (res.error || (res.status !== 0 && res.status !== 1)) {
        throw new Error(`gitleaks scan failed for ${newPath}: ${res.stderr || res.error?.message}`);
      }
      const findings = res.stdout.trim() ? JSON.parse(res.stdout) : [];
      for (const item of findings) {
        const rule = item.RuleID;
        const secret = item.Secret;
        if (typeof rule !== "string" || typeof secret !== "string") continue;
        const secretDigest = sha256Text(secret);
        const oldFp = fingerprintOf(`${rule}:${oldPath}:${secretDigest}`);
        const newFp = fingerprintOf(`${rule}:${newPath}:${secretDigest}`);
        for (const entry of entries) {
          if (entry.tool === "gitleaks" && entry.fingerprint === oldFp) {
            entry.file = newPath;
            entry.fingerprint = newFp;
            updates.push({ oldPath, newPath, rule, oldFp, newFp });
          }
        }
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  if (write && updates.length > 0) {
    writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`, "utf8");
  }
  return { updatedCount: updates.length, updates };
}

function parseArgs(argv) {
  let root = process.cwd();
  let baseRef = null;
  let toolsDir = null;
  let skipCitations = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root" && argv[i + 1]) {
      root = resolve(argv[i + 1]);
      i += 1;
    } else if (arg === "--base" && argv[i + 1]) {
      baseRef = argv[i + 1];
      i += 1;
    } else if (arg === "--tools" && argv[i + 1]) {
      toolsDir = resolve(argv[i + 1]);
      i += 1;
    } else if (arg === "--skip-citations") {
      skipCitations = true;
    } else {
      return null;
    }
  }
  return { root, baseRef, toolsDir, skipCitations };
}

function runCli() {
  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed) {
    console.error(
      "Usage: node scripts/hygiene/regenerate-internal-ref-strip.mjs [--root <dir>] [--base <git-ref>] [--tools <dir>] [--skip-citations]",
    );
    process.exitCode = 2;
    return;
  }

  const { root, baseRef, toolsDir, skipCitations } = parsed;
  const allRenames = new Map();
  if (baseRef) {
    for (const [oldPath, newPath] of planPathRenames(listTrackedFilesAtRef(root, baseRef))) {
      allRenames.set(oldPath, newPath);
    }
  }

  // Step 1: Strip tracker ids and rename tracker-named paths.
  const stripResult = runStripInternalRefs(root, { write: true });
  for (const [oldPath, newPath] of stripResult.renames) {
    allRenames.set(oldPath, newPath);
  }
  console.log(
    `regenerate[1/5]: strip-internal-refs updated ${stripResult.modifiedCount} file(s), renamed ${stripResult.renamedCount} path(s).`,
  );

  // Step 2: Format newly renamed and modified JS/TS files.
  runNode("scripts/format.mjs", [], root);
  console.log("regenerate[2/5]: format complete.");

  // Step 3: Refresh c26 census SHA-256 digests.
  const censusResult = refreshC26CensusDigests(root);
  console.log(`regenerate[3/5]: c26 census updated ${censusResult.updatedCount} digest(s).`);

  // Step 4: Refresh docs/citations.lock/ for in-place stripped lines (line counts are preserved by strip-internal-refs).
  if (!skipCitations) {
    runNode("scripts/check-public-docs.mjs", ["--only", "citation-lock", "--update-lock"], root);
    runNode("scripts/check-public-docs.mjs", ["--only", "citation-lock"], root);
    console.log("regenerate[4/5]: citation-lock refreshed and verified.");
  } else {
    console.log("regenerate[4/5]: citation-lock skipped (--skip-citations).");
  }

  // Step 5: Re-fingerprint renamed gitleaks entries in scripts/ci/security/baseline.json.
  const { gitleaksBin, cleanup } = ensureGitleaksBin(root, toolsDir);
  try {
    const fpResult = reFingerprintGitleaksBaseline({
      repositoryRoot: root,
      renames: allRenames,
      gitleaksBin,
      write: true,
    });
    console.log(
      `regenerate[5/5]: re-fingerprinted ${fpResult.updatedCount} gitleaks baseline entry(s).`,
    );
    for (const u of fpResult.updates) {
      console.log(
        `  ${u.oldPath} -> ${u.newPath}: ${u.oldFp.slice(0, 12)} -> ${u.newFp.slice(0, 12)}`,
      );
    }
  } finally {
    cleanup();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
