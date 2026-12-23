import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadPackagePublication } from "../docs/generate-package-reference.mjs";
import { publishedNpmName } from "./coordinates.mjs";
import { validateNpmPublishReceipts } from "./npm-publish-receipts.mjs";

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const RECEIPTS_FILE = path.join(REPO, "release/npm-publish-receipts.json");
const VERSION_POLICY_FILE = path.join(REPO, "release/version-policy.json");

function loadInputs() {
  const { distribution, receipts } = loadPackagePublication(REPO);
  const raw = JSON.parse(readFileSync(RECEIPTS_FILE, "utf8"));
  const versionPolicy = JSON.parse(readFileSync(VERSION_POLICY_FILE, "utf8"));
  return { distribution, receipts, raw, versionPolicy };
}

test("release/npm-publish-receipts.json records verified provenance for every published release and package", () => {
  const { distribution, receipts, raw, versionPolicy } = loadInputs();
  const expectedPackages = [distribution.ship.cli, ...distribution.ship.libraries].map((ws) =>
    publishedNpmName(distribution, ws),
  );
  assert.equal(expectedPackages.length, 32);

  const summary = validateNpmPublishReceipts(raw, { distribution, versionPolicy });
  assert.equal(summary.publishedPackages, 32);
  assert.equal(summary.unpublishedPackages, 0);
  assert.equal(summary.publishedPackages + summary.unpublishedPackages, expectedPackages.length);
  assert.equal(summary.latestRelease, "1.9.0");

  // Top-level receipts remain 1-per-published-package for docs generators & publicationSummary
  assert.equal(raw.version, 1);
  assert.equal(raw.receipts.length, receipts.length);
  assert.equal(receipts.length, 32);

  // Every published release on registry.npmjs.org is receipted: 8 releases x 25 packages, then 1.7.0,
  // where the 7 packages added to the release set first published, 1.8.0, 1.8.1, 1.8.2, 1.8.3 and 1.9.0, x 32 (200 + 192 = 392)
  const recordedPublishedVersions = raw.releases.map((r) => r.version);
  assert.deepEqual(recordedPublishedVersions, [
    "1.0.0",
    "1.0.1",
    "1.2.0",
    "1.3.0",
    "1.4.0",
    "1.4.1",
    "1.4.2",
    "1.5.0",
    "1.7.0",
    "1.8.0",
    "1.8.1",
    "1.8.2",
    "1.8.3",
    "1.9.0",
  ]);
  assert.equal(summary.totalReceipts, 25 * 8 + 32 * 6);
  for (const rel of raw.releases) {
    assert.equal(rel.receipts.length, rel.version === "1.7.0" || rel.version === "1.8.0" || rel.version === "1.8.1" || rel.version === "1.8.2" || rel.version === "1.8.3" || rel.version === "1.9.0" ? 32 : 25, rel.version);
  }

  // 1.1.0 was never published to npm, and 1.6.0 published GHCR and PyPI but not npm; both are explicitly distinguished
  assert.deepEqual(
    raw.unpublishedReleases.map((r) => r.version),
    ["1.1.0", "1.6.0"],
  );

  // Every release >= 1.2.0 carries live SLSA v1 provenance attestations
  for (const rel of raw.releases) {
    const expectedStatus =
      rel.version === "1.0.0" || rel.version === "1.0.1" ? "unattested" : "attested";
    for (const receipt of rel.receipts) {
      assert.equal(receipt.attestation.status, expectedStatus, `${receipt.package}@${rel.version}`);
    }
  }
});

test("validateNpmPublishReceipts fails closed when a version-policy release is missing", () => {
  const { distribution, raw, versionPolicy } = loadInputs();
  const mutated = structuredClone(raw);
  mutated.releases = mutated.releases.filter((r) => r.version !== "1.4.2");
  assert.throws(
    () => validateNpmPublishReceipts(mutated, { distribution, versionPolicy }),
    /version-policy release 1\.4\.2 missing/,
  );
});

test("validateNpmPublishReceipts fails closed when a release omits a published package", () => {
  const { distribution, raw, versionPolicy } = loadInputs();
  const mutated = structuredClone(raw);
  mutated.releases[2].receipts.pop();
  assert.throws(
    () => validateNpmPublishReceipts(mutated, { distribution, versionPolicy }),
    /is in an earlier published release but has no receipt here/,
  );
});

test("validateNpmPublishReceipts fails closed when the latest release omits a published package", () => {
  const { distribution, raw, versionPolicy } = loadInputs();
  const mutated = structuredClone(raw);
  // A package that joined the release set after the first release: dropped from every release, the
  // later-release rule has nothing to compare, so only the latest-release rule can catch it.
  const first = new Set(raw.releases[0].receipts.map((r) => r.package));
  const joined = raw.releases.at(-1).receipts.map((r) => r.package).find((pkg) => !first.has(pkg));
  assert.ok(joined, "a package joined the release set after the first release");
  for (const rel of mutated.releases) rel.receipts = rel.receipts.filter((r) => r.package !== joined);
  assert.throws(
    () => validateNpmPublishReceipts(mutated, { distribution, versionPolicy }),
    /top-level receipts must match|expected 32 package receipts, got 31/,
  );
});

test("validateNpmPublishReceipts fails closed on duplicate integrity hash across releases", () => {
  const { distribution, raw, versionPolicy } = loadInputs();
  const mutated = structuredClone(raw);
  mutated.releases[1].receipts[0].integrity = mutated.releases[0].receipts[0].integrity;
  assert.throws(
    () => validateNpmPublishReceipts(mutated, { distribution, versionPolicy }),
    /duplicate integrity hash/,
  );
});

test("validateNpmPublishReceipts fails closed on malformed sha512 integrity length", () => {
  const { distribution, raw, versionPolicy } = loadInputs();
  const mutated = structuredClone(raw);
  mutated.releases[0].receipts[0].integrity = "sha512-AAAA";
  assert.throws(
    () => validateNpmPublishReceipts(mutated, { distribution, versionPolicy }),
    /invalid sha512 integrity/,
  );
});

test("validateNpmPublishReceipts fails closed on mismatched gitHead vs version-policy.json", () => {
  const { distribution, raw, versionPolicy } = loadInputs();
  const mutated = structuredClone(raw);
  mutated.releases[0].gitHead = "0".repeat(40);
  assert.throws(
    () => validateNpmPublishReceipts(mutated, { distribution, versionPolicy }),
    /does not match version-policy commit/,
  );
});

test("validateNpmPublishReceipts fails closed if a >= 1.2.0 release lacks SLSA attestation", () => {
  const { distribution, raw, versionPolicy } = loadInputs();
  const mutated = structuredClone(raw);
  mutated.releases[3].receipts[0].attestation = { status: "unattested", note: "missing" };
  assert.throws(
    () => validateNpmPublishReceipts(mutated, { distribution, versionPolicy }),
    /releases >= 1\.2\.0 must have attestation\.status="attested"/,
  );
});

test("validateNpmPublishReceipts fails closed when top-level receipts drift from latest release", () => {
  const { distribution, raw, versionPolicy } = loadInputs();
  const mutated = structuredClone(raw);
  mutated.receipts[0].publishedAt = "2026-12-17T00:00:00.000Z";
  assert.throws(
    () => validateNpmPublishReceipts(mutated, { distribution, versionPolicy }),
    /top-level receipts must match/,
  );
});

test("validateNpmPublishReceipts fails closed when a shipped package is neither published nor unpublished", () => {
  const { distribution, raw, versionPolicy } = loadInputs();
  const mutated = structuredClone(raw);
  mutated.receipts.pop();
  assert.throws(
    () => validateNpmPublishReceipts(mutated, { distribution, versionPolicy }),
    /missing from both receipts and unpublishedPackages/,
  );
});

test("validateNpmPublishReceipts fails closed on non-canonical tarball URL", () => {
  const { distribution, raw, versionPolicy } = loadInputs();
  const mutated = structuredClone(raw);
  mutated.releases[0].receipts[0].tarball = "https://example.invalid/bad.tgz";
  assert.throws(
    () => validateNpmPublishReceipts(mutated, { distribution, versionPolicy }),
    /tarball .* must equal/,
  );
});
