// The release workflow rehearses and proves; it never publishes. These checks keep it that way until the
// launch gate changes them on purpose.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { REPO_ROOT } from "./coordinates.mjs";

const source = readFileSync(path.join(REPO_ROOT, ".github", "workflows", "release.yml"), "utf8");
const live = source
  .split("\n")
  .filter((line) => !/^\s*#/.test(line))
  .join("\n");

test("the release workflow runs only by hand", () => {
  assert.match(live, /^on:\n {2}workflow_dispatch:/m);
  assert.doesNotMatch(live, /^\s{2}(push|pull_request|release|schedule|workflow_run):/m);
});

test("no live step can publish or reach a publishing credential", () => {
  for (const pattern of [/\bnpm publish\b/, /\bpnpm (--filter \S+ )?publish\b/, /\btwine upload\b/, /pypi-publish/, /NODE_AUTH_TOKEN/, /NPM_TOKEN/, /secrets\./]) {
    assert.doesNotMatch(live, pattern, `release.yml has a live ${pattern}`);
  }
});

test("the install proof builds, stages and proves against the private registry, keeping its receipts", () => {
  const job = live.slice(live.indexOf("\n  install-proof:"));
  assert.ok(job.length > 20, "release.yml has an install-proof job");
  for (const command of ["pnpm docs:options-check", "pnpm test:release", "node scripts/release/installer-update-proof.mjs --bundle packages/cli/dist-bundle", "node scripts/release/build-release.mjs", "node scripts/release/hostile-tree-proof.mjs --release", "node scripts/pack-studio-e2e-kit.mjs --check", "node scripts/publish-studio-ui.mjs --release", "node scripts/release/registry-proof.mjs"]) {
    assert.ok(job.includes(command), `install-proof runs ${command}`);
  }
  assert.match(job, /permissions:\n\s+contents: read/);
  // Pinned to a commit, as .github/workflow-policy.json requires of every action (scripts/ci/security/actions.lock.json).
  assert.match(job, /uses: actions\/upload-artifact@[0-9a-f]{40} # v\d+(\.\d+)*\n/);
});

test("runtime-image-dry-run has no write scope, no login, no --push or type=registry, and outputs type=oci", () => {
  const start = live.indexOf("\n  runtime-image-dry-run:");
  assert.ok(start >= 0, "release.yml has a runtime-image-dry-run job");
  const rest = live.slice(start + 1);
  const next = rest.search(/\n {2}[a-z][a-z0-9-]*:\n/);
  const job = next < 0 ? rest : rest.slice(0, next);
  assert.match(job, /if: \$\{\{ github\.event_name == 'workflow_dispatch' && github\.event\.inputs\.confirm == 'dry-run' \}\}/);
  assert.match(job, /permissions:\n\s+contents: read\n/);
  assert.doesNotMatch(job, /: write\b/, "runtime-image-dry-run holds a write scope");
  assert.doesNotMatch(job, /id-token|packages:/);
  for (const pattern of [/docker login/, /login-action/, /--push\b/, /type=registry/, /push=true/, /--local-registry/, /cosign/, /ghcr\.io\/.*:\$/, /secrets\./, /GITHUB_TOKEN/]) {
    assert.doesNotMatch(job, pattern, `runtime-image-dry-run has a live ${pattern}`);
  }
  assert.ok(job.includes("node scripts/release/runtime-image.mjs --dry-run --out \"$RUNNER_TEMP/runtime-image\""), "runtime-image-dry-run runs the script's dry run");
  assert.match(job, /pnpm --filter '@omega\/cli\.\.\.' --sort build/);
  assert.match(job, /uses: actions\/upload-artifact@[0-9a-f]{40} # v\d+(\.\d+)*\n/);
  assert.match(job, /runtime\.oci\.tar/);
  assert.match(job, /runtime-image\.sbom\.cdx\.json/);
});

test("runtime-image-dry-run fails unless the OCI archive's index lists linux/amd64 and linux/arm64", () => {
  const start = live.indexOf("\n  runtime-image-dry-run:");
  const rest = live.slice(start + 1);
  const next = rest.search(/\n {2}[a-z][a-z0-9-]*:\n/);
  const job = next < 0 ? rest : rest.slice(0, next);
  const step = job.slice(job.indexOf("- name: The OCI archive holds the two-architecture image index"));
  const body = step.slice(0, step.indexOf("\n      - name: Keep the SBOM"));
  assert.ok(body.length > 0 && body !== step, "the index step precedes the upload step");
  assert.match(body, /index\.json/);
  assert.match(body, /\bjq -s -e\b/, "the step asserts with jq -e, so a missing platform is a non-zero exit");
  assert.match(body, /"linux\/amd64"/);
  assert.match(body, /"linux\/arm64"/);
  assert.match(body, /\.manifests\[0\]\.digest/, "the nested index blob is read too: buildx lists its platforms there");
  assert.doesNotMatch(body, /continue-on-error|\|\| true/);
});

test("package-dry-run checks options tables before building", () => {
  const start = live.indexOf("\n  package-dry-run:");
  const rest = live.slice(start + 1);
  const next = rest.search(/\n {2}[a-z][a-z0-9-]*:\n/);
  const job = next < 0 ? rest : rest.slice(0, next);
  assert.ok(job.includes("pnpm docs:options-check"), "package-dry-run runs pnpm docs:options-check");
});
