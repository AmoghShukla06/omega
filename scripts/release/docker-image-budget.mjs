#!/usr/bin/env node
/**
 * Docker image size budgets and runtime-staging invariants for published Omega images.
 *
 * Usage:
 *   node scripts/release/docker-image-budget.mjs --check-dockerfiles
 *   node scripts/release/docker-image-budget.mjs --image omega-cli=omega-cli:dev --image omega-server=omega-server:dev
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const MIB = 1024 * 1024;

/** Maximum uncompressed virtual image sizes (`docker image inspect .Size`) in bytes. */
export const DOCKER_IMAGE_SIZE_BUDGETS_BYTES = Object.freeze({
  "omega-cli": 550 * MIB,
  "omega-server": 550 * MIB,
  "omega-studio": 550 * MIB,
  "omega-sandbox": 650 * MIB,
  "omega-computer": 1600 * MIB,
});

export const WORKSPACE_DOCKERFILES = Object.freeze([
  "Dockerfile",
  "docker/agent-server.Dockerfile",
  "docker/studio.Dockerfile",
]);

/**
 * Verify that the workspace Dockerfiles strip dev node_modules before installing prod dependencies and
 * exclude TypeScript declaration/source-map/tsbuildinfo artifacts from the runtime tree.
 */
export function checkDockerfileBudgets(repoRoot = REPO_ROOT) {
  const errors = [];
  for (const relPath of WORKSPACE_DOCKERFILES) {
    const source = readFileSync(path.join(repoRoot, relPath), "utf8");
    if (!/rm -rf node_modules packages\/\*\/node_modules/.test(source)) {
      errors.push(
        `${relPath}: must clean dev node_modules before \`pnpm install --prod\` so dev tools (biome, vitest) are not shipped.`,
      );
    }
    if (!/pnpm install --frozen-lockfile --offline --prod\b/.test(source)) {
      errors.push(`${relPath}: must install only production dependencies into /runtime.`);
    }
    if (
      !/\*\.map/.test(source) ||
      !/\*\.d\.ts/.test(source) ||
      !/\*\.tsbuildinfo/.test(source) ||
      !/-delete\b/.test(source)
    ) {
      errors.push(
        `${relPath}: must delete *.map, *.d.ts, and *.tsbuildinfo artifacts from /runtime/packages/*/dist.`,
      );
    }
  }
  const cliDockerfile = readFileSync(path.join(repoRoot, "Dockerfile"), "utf8");
  const runtimeSection = cliDockerfile.split(/^FROM\s+.*\s+AS\s+runtime\b/m)[1] ?? "";
  if (/corepack enable/.test(runtimeSection)) {
    errors.push(
      "Dockerfile: runtime stage should not run `corepack enable` (not needed to run dist/index.js).",
    );
  }
  return errors;
}

/** Check parsed `{ name, sizeBytes }[]` entries against `DOCKER_IMAGE_SIZE_BUDGETS_BYTES`. */
export function evaluateImageSizes(entries, budgets = DOCKER_IMAGE_SIZE_BUDGETS_BYTES) {
  const failures = [];
  const results = [];
  for (const entry of entries) {
    if (!Object.hasOwn(budgets, entry.name)) {
      failures.push(`Unknown budget image key ${JSON.stringify(entry.name)}`);
      continue;
    }
    if (!Number.isFinite(entry.sizeBytes) || entry.sizeBytes <= 0) {
      failures.push(`${entry.name}: invalid image size ${entry.sizeBytes}`);
      continue;
    }
    const maxBytes = budgets[entry.name];
    const ok = entry.sizeBytes <= maxBytes;
    const sizeMiB = (entry.sizeBytes / MIB).toFixed(1);
    const maxMiB = (maxBytes / MIB).toFixed(1);
    results.push({
      name: entry.name,
      image: entry.image,
      sizeBytes: entry.sizeBytes,
      maxBytes,
      ok,
    });
    if (!ok) {
      failures.push(
        `${entry.name} (${entry.image}) is ${sizeMiB} MiB, exceeding budget ${maxMiB} MiB`,
      );
    }
  }
  return { ok: failures.length === 0, failures, results };
}

export function inspectDockerImageSize(image, exec = spawnSync) {
  const res = exec("docker", ["image", "inspect", image, "--format", "{{ .Size }}"], {
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(
      `docker image inspect failed for ${image}: ${(res.stderr || res.stdout || "").trim()}`,
    );
  }
  const parsed = Number.parseInt(res.stdout.trim(), 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(
      `Unexpected docker image size output for ${image}: ${JSON.stringify(res.stdout)}`,
    );
  }
  return parsed;
}

function main(argv) {
  let checkFiles = false;
  const images = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check-dockerfiles") {
      checkFiles = true;
    } else if (arg === "--image") {
      const val = argv[++i];
      if (!val || !val.includes("=")) {
        console.error("--image requires <name>=<docker-ref>");
        return 2;
      }
      const eq = val.indexOf("=");
      images.push({ name: val.slice(0, eq), image: val.slice(eq + 1) });
    } else {
      console.error(`Unknown argument: ${arg}`);
      return 2;
    }
  }
  if (!checkFiles && images.length === 0) checkFiles = true;

  if (checkFiles) {
    const fileErrors = checkDockerfileBudgets();
    if (fileErrors.length > 0) {
      for (const err of fileErrors) console.error(err);
      return 1;
    }
    console.log(`Dockerfile budget invariants passed (${WORKSPACE_DOCKERFILES.length} files).`);
  }

  if (images.length > 0) {
    const measured = images.map((item) => ({
      ...item,
      sizeBytes: inspectDockerImageSize(item.image),
    }));
    const verdict = evaluateImageSizes(measured);
    for (const row of verdict.results) {
      console.log(
        `${row.ok ? "PASS" : "FAIL"} ${row.name} (${row.image}): ${(row.sizeBytes / MIB).toFixed(1)} MiB / ${(row.maxBytes / MIB).toFixed(1)} MiB`,
      );
    }
    if (!verdict.ok) {
      for (const err of verdict.failures) console.error(`::error::${err}`);
      return 1;
    }
  }
  return 0;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
) {
  process.exitCode = main(process.argv.slice(2));
}
