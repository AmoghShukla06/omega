#!/usr/bin/env node
/**
 * Keep the version the source tree builds in step with the releases it has shipped.
 *
 *   node scripts/version-policy/check-source-version.mjs
 *
 * `omega --version`, the docs package reference and docs claims all read the workspace manifests,
 * so a manifest left at an older version than the newest recorded release reports the wrong
 * version after every release. Fails when:
 *   - the root `package.json` version is not an x.y.z version;
 *   - a `packages/<dir>/package.json` names another version than the root (one version group);
 *   - the root version is behind the newest release in `release/version-policy.json`. The pull
 *     request that records a release sets every manifest to that release's version and updates the
 *     matching `CHANGELOG.md` section and `docs/public-docs/releases/<version>.md` page.
 */

import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { REPO_ROOT, VERSION_POLICY_FILE, readJson } from "./lib/policy.mjs";
import { latestRelease } from "./lib/release-history.mjs";
import { compareVersions, isVersion } from "./lib/semver.mjs";

/** Problems with the source tree's manifest versions under `root`; empty when they are in step. */
export function sourceVersionProblems(root = REPO_ROOT) {
  const problems = [];
  const version = readJson(root, "package.json").version;
  if (!isVersion(version ?? ""))
    return [`package.json version ${JSON.stringify(version)} is not an x.y.z version`];
  const packagesDir = path.join(root, "packages");
  for (const dir of readdirSync(packagesDir).sort()) {
    const manifest = `packages/${dir}/package.json`;
    if (!existsSync(path.join(root, manifest))) continue;
    const own = readJson(root, manifest).version;
    if (own !== version)
      problems.push(
        `${manifest} is at ${own}, expected ${version} (package.json): every package builds the same version`,
      );
  }
  const newest = latestRelease(readJson(root, VERSION_POLICY_FILE));
  if (newest && compareVersions(version, newest.version) < 0) {
    problems.push(
      `package.json is at ${version}, behind the newest recorded release ${newest.version} (${VERSION_POLICY_FILE}): ` +
        `the pull request that records a release sets every manifest to that version and adds matching release notes`,
    );
  }
  return problems;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const problems = sourceVersionProblems();
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
  console.log("source manifests build the newest recorded release or later");
}
