#!/usr/bin/env node
// Validate, verify against live registry.npmjs.org, or sync release/npm-publish-receipts.json.
//
//   node scripts/release/npm-publish-receipts.mjs --check        # offline schema & completeness check
//   node scripts/release/npm-publish-receipts.mjs --verify-live  # cross-check every receipt against live npm
//   node scripts/release/npm-publish-receipts.mjs --sync         # fetch live npm + SLSA provenance and write
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadDistribution, PUBLIC_NPM_REGISTRY, publishedNpmName } from "./coordinates.mjs";
import { isReleaseVersion } from "./registry-leftovers.mjs";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const RECEIPTS_REL = "release/npm-publish-receipts.json";
const VERSION_POLICY_REL = "release/version-policy.json";
const DISTRIBUTION_REL = "release/distribution.json";
const SLSA_PREDICATE_TYPE = "https://slsa.dev/provenance/v1";
const PUBLISH_WORKFLOW_PATH = ".github/workflows/publish.yml";
const FIRST_ATTESTED_VERSION = [1, 2, 0];
const UNATTESTED_NOTE =
  "Published directly to registry.npmjs.org without Sigstore provenance attestation; verified by dist.integrity sha512 and dist.shasum.";
const GITHUB_RELEASES_BASE = "https://github.com/future-agi/omega/releases/tag/";
const EXACT_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const HEX_40 = /^[0-9a-f]{40}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const INVOCATION_ID =
  /^https:\/\/github\.com\/future-agi\/omega\/actions\/runs\/\d+\/attempts\/\d+$/;

function parseSemver(version) {
  const match = EXACT_SEMVER.exec(String(version));
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) throw new Error(`invalid semver comparison: ${a} vs ${b}`);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

function isAtLeast(version, floorTuple) {
  const parsed = parseSemver(version);
  if (!parsed) return false;
  for (let i = 0; i < 3; i++) {
    if (parsed[i] !== floorTuple[i]) return parsed[i] > floorTuple[i];
  }
  return true;
}

function canonicalTarballUrl(registry, pkg, version) {
  const unscoped = pkg.includes("/") ? pkg.split("/")[1] : pkg;
  return `${registry}${pkg}/-/${unscoped}-${version}.tgz`;
}

function canonicalAttestationUrl(registry, pkg, version) {
  return `${registry}-/npm/v1/attestations/${pkg.replaceAll("/", "%2f")}@${version}`;
}

function isValidSha512Integrity(value) {
  if (typeof value !== "string" || !value.startsWith("sha512-")) return false;
  const b64 = value.slice("sha512-".length);
  if (!/^[A-Za-z0-9+/]+=*$/.test(b64)) return false;
  const decoded = Buffer.from(b64, "base64");
  return decoded.length === 64 && decoded.toString("base64") === b64;
}

function isValidUtcIso(value) {
  if (typeof value !== "string" || !ISO_UTC.test(value)) return false;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return false;
  return new Date(ms).toISOString().replace(/\.000Z$/, "Z") === value.replace(/\.000Z$/, "Z");
}

function shippedPackageMap(distribution) {
  const map = new Map();
  for (const ws of [distribution.ship.cli, ...distribution.ship.libraries]) {
    map.set(publishedNpmName(distribution, ws), ws);
  }
  return map;
}

function validateReceiptEntry(
  receipt,
  context,
  { expectedPackages, expectedVersion, expectedGitHead, registry },
) {
  const fail = (reason) => {
    throw new Error(`${context}: ${reason}`);
  };
  if (!receipt || typeof receipt !== "object") fail("receipt must be an object");
  const pkg = receipt.package;
  if (typeof pkg !== "string" || !expectedPackages.has(pkg))
    fail(`unexpected or unshipped package ${String(pkg)}`);
  if (receipt.workspacePackage !== expectedPackages.get(pkg)) {
    fail(
      `workspacePackage ${String(receipt.workspacePackage)} does not match ${expectedPackages.get(pkg)}`,
    );
  }
  if (typeof receipt.version !== "string" || !EXACT_SEMVER.test(receipt.version)) {
    fail(`invalid semver version ${String(receipt.version)}`);
  }
  if (expectedVersion !== undefined && receipt.version !== expectedVersion) {
    fail(`version ${receipt.version} does not match expected ${expectedVersion}`);
  }
  if (receipt.registry !== registry)
    fail(`registry ${String(receipt.registry)} must equal ${registry}`);
  if (!isValidUtcIso(receipt.publishedAt))
    fail(`invalid publishedAt ${String(receipt.publishedAt)}`);
  if (typeof receipt.gitHead !== "string" || !HEX_40.test(receipt.gitHead)) {
    fail(`invalid 40-char gitHead ${String(receipt.gitHead)}`);
  }
  if (expectedGitHead !== undefined && receipt.gitHead !== expectedGitHead) {
    fail(`gitHead ${receipt.gitHead} does not match release commit ${expectedGitHead}`);
  }
  if (!isValidSha512Integrity(receipt.integrity))
    fail(`invalid sha512 integrity ${String(receipt.integrity)}`);
  if (typeof receipt.shasum !== "string" || !HEX_40.test(receipt.shasum)) {
    fail(`invalid 40-char shasum ${String(receipt.shasum)}`);
  }
  const expectedTarball = canonicalTarballUrl(registry, pkg, receipt.version);
  if (receipt.tarball !== expectedTarball) {
    fail(`tarball ${String(receipt.tarball)} must equal ${expectedTarball}`);
  }
  const att = receipt.attestation;
  if (!att || typeof att !== "object") fail("attestation record required");
  const mustBeAttested = isAtLeast(receipt.version, FIRST_ATTESTED_VERSION);
  if (mustBeAttested) {
    if (att.status !== "attested")
      fail(`releases >= 1.2.0 must have attestation.status="attested", got ${String(att.status)}`);
    const expectedUrl = canonicalAttestationUrl(registry, pkg, receipt.version);
    if (typeof att.url !== "string" || att.url.toLowerCase() !== expectedUrl.toLowerCase()) {
      fail(`attestation.url ${String(att.url)} must equal ${expectedUrl}`);
    }
    if (att.predicateType !== SLSA_PREDICATE_TYPE) {
      fail(`attestation.predicateType must equal ${SLSA_PREDICATE_TYPE}`);
    }
    if (att.workflow !== PUBLISH_WORKFLOW_PATH) {
      fail(`attestation.workflow must equal ${PUBLISH_WORKFLOW_PATH}`);
    }
    if (typeof att.invocationId !== "string" || !INVOCATION_ID.test(att.invocationId)) {
      fail(`invalid attestation.invocationId ${String(att.invocationId)}`);
    }
  } else if (att.status === "unattested") {
    if (typeof att.note !== "string" || att.note.trim().length === 0) {
      fail("unattested receipt requires non-empty attestation.note");
    }
  } else if (att.status !== "attested") {
    fail(`invalid attestation.status ${String(att.status)}`);
  }
}

/**
 * Validate release/npm-publish-receipts.json against release/distribution.json and
 * release/version-policy.json. Throws on any schema, completeness, or integrity error.
 */
export function validateNpmPublishReceipts(document, { distribution, versionPolicy }) {
  const fail = (reason) => {
    throw new Error(`release/npm-publish-receipts.json: ${reason}`);
  };
  if (!document || typeof document !== "object") fail("document must be an object");
  if (document.version !== 1) fail(`unsupported version ${String(document.version)}`);
  if (document.registry !== PUBLIC_NPM_REGISTRY) fail(`registry must equal ${PUBLIC_NPM_REGISTRY}`);
  if (typeof document.latestRelease !== "string" || !EXACT_SEMVER.test(document.latestRelease)) {
    fail(`invalid latestRelease ${String(document.latestRelease)}`);
  }
  if (!Array.isArray(document.receipts)) fail("receipts must be an array");
  if (!Array.isArray(document.releases) || document.releases.length === 0)
    fail("releases must be a non-empty array");
  if (!Array.isArray(document.unpublishedReleases)) fail("unpublishedReleases must be an array");
  if (!Array.isArray(document.unpublishedPackages)) fail("unpublishedPackages must be an array");

  const expectedPackages = shippedPackageMap(distribution);
  const policyReleases = new Map(versionPolicy.releases.map((r) => [r.version, r]));

  // 1. Validate top-level receipts (latest published release per published package)
  const publishedPackageSet = new Set();
  for (const [i, receipt] of document.receipts.entries()) {
    validateReceiptEntry(receipt, `receipts[${i}]`, {
      expectedPackages,
      expectedVersion: document.latestRelease,
      expectedGitHead: policyReleases.get(document.latestRelease)?.commit,
      registry: document.registry,
    });
    if (receipt.distTag !== "latest")
      fail(`receipts[${i}]: top-level receipt must carry distTag="latest"`);
    if (publishedPackageSet.has(receipt.package))
      fail(`receipts[${i}]: duplicate package ${receipt.package}`);
    publishedPackageSet.add(receipt.package);
  }
  if (publishedPackageSet.size === 0) fail("at least one published package receipt is required");

  // 2. Validate unpublishedPackages partitions the remaining shipped packages cleanly
  const unpublishedPackageSet = new Set();
  for (const [i, entry] of document.unpublishedPackages.entries()) {
    if (!entry || typeof entry !== "object") fail(`unpublishedPackages[${i}] must be an object`);
    if (typeof entry.package !== "string" || !expectedPackages.has(entry.package)) {
      fail(`unpublishedPackages[${i}]: unexpected package ${String(entry.package)}`);
    }
    if (entry.workspacePackage !== expectedPackages.get(entry.package)) {
      fail(`unpublishedPackages[${i}]: workspacePackage mismatch for ${entry.package}`);
    }
    if (entry.registry !== document.registry) fail(`unpublishedPackages[${i}]: registry mismatch`);
    if (entry.status !== "unpublished" || entry.httpStatus !== 404) {
      fail(`unpublishedPackages[${i}]: expected status="unpublished" and httpStatus=404`);
    }
    if (typeof entry.note !== "string" || entry.note.trim().length === 0) {
      fail(`unpublishedPackages[${i}]: non-empty note required`);
    }
    if (publishedPackageSet.has(entry.package)) {
      fail(`unpublishedPackages[${i}]: ${entry.package} overlaps published receipts`);
    }
    if (unpublishedPackageSet.has(entry.package)) {
      fail(`unpublishedPackages[${i}]: duplicate package ${entry.package}`);
    }
    unpublishedPackageSet.add(entry.package);
  }
  for (const pkg of expectedPackages.keys()) {
    if (!publishedPackageSet.has(pkg) && !unpublishedPackageSet.has(pkg)) {
      fail(`shipped package ${pkg} missing from both receipts and unpublishedPackages`);
    }
  }

  // 3. Validate every published release in releases[]
  const seenReleaseVersions = new Set();
  const seenIntegrities = new Set();
  const seenShasums = new Set();
  let totalReceipts = 0;
  let previousReleasePackages = new Set();

  for (let i = 0; i < document.releases.length; i++) {
    const rel = document.releases[i];
    if (!rel || typeof rel !== "object") fail(`releases[${i}] must be an object`);
    if (typeof rel.version !== "string" || !EXACT_SEMVER.test(rel.version)) {
      fail(`releases[${i}]: invalid version ${String(rel.version)}`);
    }
    if (seenReleaseVersions.has(rel.version))
      fail(`releases[${i}]: duplicate release version ${rel.version}`);
    if (i > 0 && compareSemver(document.releases[i - 1].version, rel.version) >= 0) {
      fail(
        `releases[${i}]: releases must be sorted strictly ascending (${document.releases[i - 1].version} -> ${rel.version})`,
      );
    }
    seenReleaseVersions.add(rel.version);

    const policy = policyReleases.get(rel.version);
    if (!policy)
      fail(`releases[${i}]: version ${rel.version} is not recorded in release/version-policy.json`);
    if (rel.tag !== `v${rel.version}`) fail(`releases[${i}]: tag must equal v${rel.version}`);
    if (typeof rel.gitHead !== "string" || !HEX_40.test(rel.gitHead)) {
      fail(`releases[${i}]: invalid 40-char gitHead ${String(rel.gitHead)}`);
    }
    if (rel.gitHead !== policy.commit) {
      fail(
        `releases[${i}]: gitHead ${String(rel.gitHead)} does not match version-policy commit ${policy.commit}`,
      );
    }
    if (
      rel.githubRelease !== null &&
      rel.githubRelease !== `${GITHUB_RELEASES_BASE}v${rel.version}`
    ) {
      fail(`releases[${i}]: invalid githubRelease ${String(rel.githubRelease)}`);
    }
    if (!Array.isArray(rel.receipts) || rel.receipts.length === 0)
      fail(`releases[${i}]: receipts must be a non-empty array`);

    const releasePackages = new Set();
    for (const [j, receipt] of rel.receipts.entries()) {
      validateReceiptEntry(receipt, `releases[${i}](${rel.version}).receipts[${j}]`, {
        expectedPackages,
        expectedVersion: rel.version,
        expectedGitHead: rel.gitHead,
        registry: document.registry,
      });
      if (!publishedPackageSet.has(receipt.package)) {
        fail(
          `releases[${i}](${rel.version}).receipts[${j}]: package ${receipt.package} is not in top-level published set`,
        );
      }
      if (releasePackages.has(receipt.package)) {
        fail(`releases[${i}](${rel.version}).receipts[${j}]: duplicate package ${receipt.package}`);
      }
      releasePackages.add(receipt.package);

      if (seenIntegrities.has(receipt.integrity)) {
        fail(
          `releases[${i}](${rel.version}).receipts[${j}]: duplicate integrity hash across published tarballs`,
        );
      }
      seenIntegrities.add(receipt.integrity);
      if (seenShasums.has(receipt.shasum)) {
        fail(
          `releases[${i}](${rel.version}).receipts[${j}]: duplicate shasum across published tarballs`,
        );
      }
      seenShasums.add(receipt.shasum);
      totalReceipts++;
    }
    // A package joins the npm release set at some release (its first published version) and is in
    // every later one; the latest release carries every published package.
    for (const pkg of previousReleasePackages) {
      if (!releasePackages.has(pkg)) {
        fail(
          `releases[${i}](${rel.version}): ${pkg} is in an earlier published release but has no receipt here`,
        );
      }
    }
    if (i === document.releases.length - 1 && releasePackages.size !== publishedPackageSet.size) {
      fail(
        `releases[${i}](${rel.version}): expected ${publishedPackageSet.size} package receipts, got ${releasePackages.size}`,
      );
    }
    previousReleasePackages = releasePackages;
  }

  // 4. Validate unpublishedReleases partitions the rest of release/version-policy.json cleanly
  const seenUnpublishedReleases = new Set();
  for (const [i, entry] of document.unpublishedReleases.entries()) {
    if (!entry || typeof entry !== "object") fail(`unpublishedReleases[${i}] must be an object`);
    if (typeof entry.version !== "string" || !EXACT_SEMVER.test(entry.version)) {
      fail(`unpublishedReleases[${i}]: invalid version ${String(entry.version)}`);
    }
    const policy = policyReleases.get(entry.version);
    if (!policy)
      fail(
        `unpublishedReleases[${i}]: version ${entry.version} is not in release/version-policy.json`,
      );
    if (entry.tag !== `v${entry.version}`)
      fail(`unpublishedReleases[${i}]: tag must equal v${entry.version}`);
    if (entry.gitHead !== policy.commit) {
      fail(
        `unpublishedReleases[${i}]: gitHead ${String(entry.gitHead)} does not match version-policy commit ${policy.commit}`,
      );
    }
    if (typeof entry.reason !== "string" || entry.reason.trim().length === 0) {
      fail(`unpublishedReleases[${i}]: non-empty reason required`);
    }
    if (seenReleaseVersions.has(entry.version)) {
      fail(`unpublishedReleases[${i}]: ${entry.version} overlaps published releases`);
    }
    if (seenUnpublishedReleases.has(entry.version)) {
      fail(`unpublishedReleases[${i}]: duplicate version ${entry.version}`);
    }
    seenUnpublishedReleases.add(entry.version);
  }
  for (const version of policyReleases.keys()) {
    if (!seenReleaseVersions.has(version) && !seenUnpublishedReleases.has(version)) {
      fail(`version-policy release ${version} missing from both releases and unpublishedReleases`);
    }
  }

  // 5. Latest release entry must match top-level receipts exactly
  const latestEntry = document.releases.at(-1);
  if (latestEntry.version !== document.latestRelease) {
    fail(
      `latestRelease ${document.latestRelease} must match final releases entry ${latestEntry.version}`,
    );
  }
  if (latestEntry.distTag !== "latest") {
    fail(`final releases entry ${latestEntry.version} must carry distTag="latest"`);
  }
  if (JSON.stringify(document.receipts) !== JSON.stringify(latestEntry.receipts)) {
    fail(
      `top-level receipts must match releases[${document.releases.length - 1}].receipts (${latestEntry.version}) exactly`,
    );
  }

  return {
    publishedPackages: publishedPackageSet.size,
    unpublishedPackages: unpublishedPackageSet.size,
    publishedReleases: document.releases.length,
    unpublishedReleases: document.unpublishedReleases.length,
    totalReceipts,
    latestRelease: document.latestRelease,
  };
}

async function fetchJson(url, fetchImpl = fetch) {
  const response = await fetchImpl(url, { headers: { accept: "application/json" } });
  if (response.status === 404) return { status: 404, data: null };
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} fetching ${url}`);
  }
  return { status: response.status, data: await response.json() };
}

function listGithubReleaseTags(repoRoot) {
  try {
    const out = execFileSync("gh", ["release", "list", "--limit", "100", "--json", "tagName"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return new Set(JSON.parse(out).map((entry) => entry.tagName));
  } catch {
    return null;
  }
}

async function buildLiveReceiptsDocument(repoRoot, fetchImpl = fetch) {
  const distribution = loadDistribution(path.join(repoRoot, DISTRIBUTION_REL));
  const versionPolicy = JSON.parse(readFileSync(path.join(repoRoot, VERSION_POLICY_REL), "utf8"));
  const registry = PUBLIC_NPM_REGISTRY;
  const shipped = [distribution.ship.cli, ...distribution.ship.libraries].map((ws) => ({
    workspacePackage: ws,
    package: publishedNpmName(distribution, ws),
  }));
  const policyByVersion = new Map(versionPolicy.releases.map((r) => [r.version, r]));
  const githubTags = listGithubReleaseTags(repoRoot);

  // Fetch all 32 package documents from live npm registry
  const packuments = await Promise.all(
    shipped.map(async (item) => {
      const url = `${registry}${encodeURIComponent(item.package)}`;
      const result = await fetchJson(url, fetchImpl);
      return { ...item, ...result };
    }),
  );

  const publishedItems = packuments.filter((p) => p.status === 200);
  const unpublishedPackages = packuments
    .filter((p) => p.status === 404)
    .map((p) => ({
      package: p.package,
      workspacePackage: p.workspacePackage,
      registry,
      status: "unpublished",
      httpStatus: 404,
      note: "Declared in release/distribution.json; returns HTTP 404 on registry.npmjs.org (not yet bootstrapped or published to npm).",
    }));

  // Discover all published release versions (x.y.z with x >= 1) and non-release staging versions
  const releaseVersionsSet = new Set();
  const nonReleaseVersionsSet = new Set();
  const latestTags = new Set();
  for (const item of publishedItems) {
    if (item.data["dist-tags"]?.latest) latestTags.add(item.data["dist-tags"].latest);
    for (const ver of Object.keys(item.data.versions ?? {})) {
      if (isReleaseVersion(ver)) releaseVersionsSet.add(ver);
      else nonReleaseVersionsSet.add(ver);
    }
  }
  if (latestTags.size !== 1) {
    throw new Error(
      `expected a single consistent dist-tags.latest across published packages, got ${[...latestTags].join(", ")}`,
    );
  }
  const latestRelease = [...latestTags][0];
  const sortedReleaseVersions = [...releaseVersionsSet].sort(compareSemver);

  // Verify every live release exists in version-policy.json
  for (const ver of sortedReleaseVersions) {
    if (!policyByVersion.has(ver)) {
      throw new Error(`live npm release ${ver} is not recorded in ${VERSION_POLICY_REL}`);
    }
  }

  // Build per-release receipts with live SLSA attestation verification
  const releases = [];
  for (const ver of sortedReleaseVersions) {
    const policy = policyByVersion.get(ver);
    const tag = `v${ver}`;
    const receiptsForVersion = await Promise.all(
      publishedItems
        .filter((item) => item.data.versions?.[ver])
        .map(async (item) => {
        const vd = item.data.versions?.[ver];
        const publishedAt = item.data.time?.[ver];
        if (!publishedAt)
          throw new Error(`${item.package}@${ver} is missing time[${ver}] on ${registry}`);

        let attestation;
        let gitHead = policy.commit;
        if (vd.dist?.attestations?.url) {
          const attUrl = vd.dist.attestations.url;
          const attRes = await fetchJson(attUrl, fetchImpl);
          if (attRes.status !== 200 || !attRes.data) {
            throw new Error(`${item.package}@${ver}: failed to fetch attestation ${attUrl}`);
          }
          const slsa = attRes.data.attestations?.find(
            (a) => a.predicateType === SLSA_PREDICATE_TYPE,
          );
          if (!slsa?.bundle?.dsseEnvelope?.payload) {
            throw new Error(
              `${item.package}@${ver}: missing SLSA v1 provenance payload at ${attUrl}`,
            );
          }
          const decoded = JSON.parse(
            Buffer.from(slsa.bundle.dsseEnvelope.payload, "base64").toString("utf8"),
          );
          const attestedCommit =
            decoded.predicate?.buildDefinition?.resolvedDependencies?.[0]?.digest?.gitCommit;
          const workflowPath =
            decoded.predicate?.buildDefinition?.externalParameters?.workflow?.path;
          const invocationId = decoded.predicate?.runDetails?.metadata?.invocationId;
          if (typeof attestedCommit !== "string" || !HEX_40.test(attestedCommit)) {
            throw new Error(`${item.package}@${ver}: invalid SLSA gitCommit ${String(attestedCommit)}`);
          }
          if (attestedCommit !== policy.commit) {
            throw new Error(
              `${item.package}@${ver}: SLSA gitCommit ${attestedCommit} != version-policy commit ${policy.commit}`,
            );
          }
          gitHead = attestedCommit;
          attestation = {
            status: "attested",
            url: attUrl,
            predicateType: SLSA_PREDICATE_TYPE,
            workflow: workflowPath,
            invocationId,
          };
        } else {
          attestation = {
            status: "unattested",
            note: UNATTESTED_NOTE,
          };
        }

        const entry = {
          package: item.package,
          workspacePackage: item.workspacePackage,
          version: ver,
          registry,
          publishedAt,
          gitHead,
          integrity: vd.dist?.integrity,
          shasum: vd.dist?.shasum,
          tarball: vd.dist?.tarball,
        };
        if (ver === latestRelease) entry.distTag = "latest";
        entry.attestation = attestation;
        return entry;
      }),
    );

    const releaseCommits = new Set(receiptsForVersion.map((r) => r.gitHead));
    if (releaseCommits.size !== 1) {
      throw new Error(
        `release ${ver}: expected a single consistent gitHead across packages, got ${[...releaseCommits].join(", ")}`,
      );
    }

    const githubRelease = githubTags
      ? githubTags.has(tag)
        ? `${GITHUB_RELEASES_BASE}${tag}`
        : null
      : null;

    const releaseEntry = {
      version: ver,
      tag,
      gitHead: policy.commit,
      githubRelease,
    };
    if (ver === latestRelease) releaseEntry.distTag = "latest";
    releaseEntry.receipts = receiptsForVersion;
    releases.push(releaseEntry);
  }

  const unpublishedReleases = versionPolicy.releases
    .filter((r) => !releaseVersionsSet.has(r.version))
    .map((r) => ({
      version: r.version,
      tag: `v${r.version}`,
      gitHead: r.commit,
      reason:
        "Recorded in release/version-policy.json and tagged on GitHub, but never published to registry.npmjs.org.",
    }));

  const document = {
    version: 1,
    registry,
    latestRelease,
    excludedNonReleaseVersions: [...nonReleaseVersionsSet].sort(),
    receipts: releases.at(-1).receipts,
    releases,
    unpublishedReleases,
    unpublishedPackages,
  };

  validateNpmPublishReceipts(document, { distribution, versionPolicy });
  return document;
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const mode = args.has("--sync") ? "sync" : args.has("--verify-live") ? "verify-live" : "check";
  const receiptsPath = path.join(REPO_ROOT, RECEIPTS_REL);
  const distribution = loadDistribution(path.join(REPO_ROOT, DISTRIBUTION_REL));
  const versionPolicy = JSON.parse(readFileSync(path.join(REPO_ROOT, VERSION_POLICY_REL), "utf8"));

  if (mode === "sync") {
    const doc = await buildLiveReceiptsDocument(REPO_ROOT);
    writeFileSync(receiptsPath, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
    const summary = validateNpmPublishReceipts(doc, { distribution, versionPolicy });
    console.log(
      `npm-publish-receipts: synced ${summary.totalReceipts} live receipts across ${summary.publishedReleases} releases (${summary.publishedPackages} published, ${summary.unpublishedPackages} unpublished packages; latest=${summary.latestRelease})`,
    );
    return;
  }

  const current = JSON.parse(readFileSync(receiptsPath, "utf8"));
  const summary = validateNpmPublishReceipts(current, { distribution, versionPolicy });

  if (mode === "verify-live") {
    const live = await buildLiveReceiptsDocument(REPO_ROOT);
    if (JSON.stringify(current) !== JSON.stringify(live)) {
      console.error(
        "npm-publish-receipts: committed file drifts from live registry.npmjs.org data",
      );
      process.exit(1);
    }
    console.log(
      `npm-publish-receipts: live verification PASS (${summary.totalReceipts} receipts across ${summary.publishedReleases} releases match registry.npmjs.org byte-for-byte)`,
    );
    return;
  }

  console.log(
    `npm-publish-receipts: PASS (${summary.totalReceipts} receipts across ${summary.publishedReleases} releases; ${summary.publishedPackages} published, ${summary.unpublishedPackages} unpublished packages; latest=${summary.latestRelease})`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`npm-publish-receipts: ${error.message}`);
    process.exit(1);
  });
}
