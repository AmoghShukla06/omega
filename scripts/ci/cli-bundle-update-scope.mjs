#!/usr/bin/env node
// Whether ci.yml's cli-bundle-update job builds install.sh's bundle and runs its real update proof on this run.
//
//   node scripts/ci/cli-bundle-update-scope.mjs >> "$GITHUB_OUTPUT"    (env: BUNDLE_EVENT, BUNDLE_BASE)
//
// The job is a required check (.github/workflow-policy.json), so it runs on every pull request and merge group
// and can never be skipped as a job; this step decides whether its build and proof steps run. They run on every
// push and manual run, and on a pull request or merge group whose change touches a path in BUNDLE_PATHS. When the
// change cannot be listed (no base commit, git fails) they run. Prints `run=true` or `run=false` on stdout, and
// the reason on stderr and, when GITHUB_STEP_SUMMARY is set, in the job's summary.

import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The workspace packages install.sh's bundle inlines: @omega/cli and every workspace package its run-time
 * dependencies reach (dependencies, optionalDependencies and peerDependencies, transitively), plus each package
 * whose built dist/ a reached package's build copies into its own (@omega/studio-adapter-bridge copies
 * @omega/bridge-runtime-node into dist/node_runtime). Other devDependencies are build and test tools the bundled
 * code does not import. bundle.mjs inlines the files their entry points resolve to
 * (built dist/ files, and @omega/hub's src/*.mjs, which it ships unbuilt) and lists each one in
 * packages/cli/dist-bundle/bundle-inputs.json, so a change to any of these packages can add a load site that
 * bundle.mjs refuses. packages/cli/ also holds bundle.mjs and apply-bundle-swap.sh, and packages/studio/ holds
 * module-scope.ts, the one resolver, which starts the kept copy's --version. scripts/check-ci-workflows.test.mjs
 * reads this closure from the package.json files and fails when the list differs.
 */
export const BUNDLE_PACKAGE_DIRS = Object.freeze([
  "packages/agent-harness/",
  "packages/agent-server/",
  "packages/bench/",
  "packages/bridge-runtime-node/",
  "packages/browser-tools-provider/",
  "packages/cli/",
  "packages/code-worker-adapter/",
  "packages/computer-use-provider/",
  "packages/core/",
  "packages/gateway/",
  "packages/hub/",
  "packages/managed-client/",
  "packages/memory/",
  "packages/model-provider-adapter/",
  "packages/sandbox-hosted-provider/",
  "packages/studio/",
  "packages/studio-adapter-bridge/",
  "packages/studio-adapter-omega-agents/",
  "packages/studio-protocol/",
  "packages/studio-ui/"
]);

/**
 * What install.sh's bundle and its update proof are built from or run by. A path ending in / is a directory.
 * scripts/release/ holds installer-update-proof.mjs and load-sites.mjs.
 */
export const BUNDLE_PATHS = Object.freeze([
  ...BUNDLE_PACKAGE_DIRS,
  "install.sh",
  "scripts/install-remote.sh",
  "scripts/release/",
  "scripts/ci/cli-bundle-update-scope.mjs",
  ".github/workflows/ci.yml",
  ".github/workflows/release.yml",
  ".github/workflows/publish.yml"
]);

const ALWAYS = new Set(["push", "workflow_dispatch"]);
const NARROWED = new Set(["pull_request", "merge_group"]);

/** The changed paths that are in BUNDLE_PATHS. */
export function bundlePathsTouched(paths) {
  return paths.filter((file) => BUNDLE_PATHS.some((rule) => (rule.endsWith("/") ? file.startsWith(rule) : file === rule)));
}

/**
 * The decision for one run. `changed` is the list of changed paths, or an Error when git could not list them;
 * it is read only for a pull request or a merge group with a base commit.
 */
export function scopeDecision({ event, base, changed }) {
  if (ALWAYS.has(event)) return { run: true, reason: `every ${event} run builds install.sh's bundle and proves its update and rollback` };
  if (!NARROWED.has(event)) return { run: true, reason: `${event || "an unnamed event"} is not a pull request or a merge group, so the bundle is built and proved` };
  if (!base) return { run: true, reason: `the ${event} event names no base commit, so its change cannot be listed and the bundle is built and proved` };
  if (changed instanceof Error) {
    return { run: true, reason: `git could not list the change against ${base} (${String(changed.message).split("\n")[0]}), so the bundle is built and proved` };
  }
  const touched = bundlePathsTouched(changed);
  if (touched.length > 0) {
    const more = touched.length > 3 ? ` and ${touched.length - 3} more` : "";
    return { run: true, reason: `this change touches ${touched.slice(0, 3).join(", ")}${more}, so the bundle is built and proved` };
  }
  return { run: false, reason: `this change touches none of ${BUNDLE_PATHS.join(", ")}, so this job has nothing to build or prove` };
}

/** The paths that differ between `base` and HEAD; with --no-renames a file moved out of a bundle path counts. */
export function changedPaths(base, cwd = process.cwd()) {
  try {
    const out = execFileSync("git", ["diff", "--no-renames", "--name-only", "-z", base, "HEAD", "--"], { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
    return out.split("\0").filter(Boolean);
  } catch (error) {
    const stderr = typeof error.stderr === "string" ? error.stderr.trim() : "";
    return new Error(stderr || error.message);
  }
}

function main() {
  const event = process.env.BUNDLE_EVENT ?? "";
  const base = process.env.BUNDLE_BASE ?? "";
  const changed = NARROWED.has(event) && base ? changedPaths(base) : [];
  const { run, reason } = scopeDecision({ event, base, changed });
  const line = `cli-bundle-update: ${run ? "run" : "skip"}: ${reason}`;
  process.stderr.write(`${line}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
  process.stdout.write(`run=${run}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
