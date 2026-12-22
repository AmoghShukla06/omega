#!/usr/bin/env node
// Generate and verify detached Ed25519 signatures, SLSA v1.0 in-toto provenance statements,
// digest-bound CycloneDX 1.5 SBOMs, release metadata, and SHA256SUMS for standalone Omega CLI archives.
//
// Zero third-party dependencies: uses Node's built-in Ed25519 (`node:crypto`) in OpenSSL-compatible
// SPKI/PKCS#8 PEM and raw base64 signature format so clean machines can verify with either this script
// or standalone `sha256sum` + `openssl pkeyutl -verify -pubin -rawin` against an out-of-band pinned
// public key SHA-256 fingerprint.

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
} from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const IN_TOTO_STATEMENT_TYPE = "https://in-toto.io/Statement/v1";
export const SLSA_PROVENANCE_V1 = "https://slsa.dev/provenance/v1";
export const CLI_PROVENANCE_BUILD_TYPE =
  "https://github.com/future-agi/omega/blob/main/.github/workflows/publish.yml@v1";
export const CYCLONEDX_SERIAL_RE =
  /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/u;
export const DEFAULT_PINNED_KEY_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "release-signing-key.json",
);

export function sha256Buffer(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function sha256File(filePath) {
  return sha256Buffer(readFileSync(filePath));
}

/** Deterministic RFC-4122 UUIDv5-formatted serial number bound to content seed. */
export function contentUuid(seed) {
  const hex = createHash("sha256").update(seed).digest("hex");
  const variant = ((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `urn:uuid:${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function normalizeSha256Hex(value, label) {
  const normalized = String(value ?? "")
    .trim()
    .toLowerCase();
  if (!SHA256_HEX_RE.test(normalized)) {
    throw new Error(`Invalid ${label}: expected 64 hex characters, got ${JSON.stringify(value)}`);
  }
  return normalized;
}

export function loadPinnedPublicKeySha256(pinnedKeyPath = DEFAULT_PINNED_KEY_PATH) {
  if (!existsSync(pinnedKeyPath)) {
    return null;
  }
  const parsed = JSON.parse(readFileSync(pinnedKeyPath, "utf8"));
  if (parsed.pinnedPublicKeySha256 === null || parsed.pinnedPublicKeySha256 === undefined) {
    return null;
  }
  if (typeof parsed.pinnedPublicKeySha256 !== "string") {
    throw new Error(`Invalid pinnedPublicKeySha256 in ${pinnedKeyPath}: expected string or null`);
  }
  return normalizeSha256Hex(
    parsed.pinnedPublicKeySha256,
    `pinnedPublicKeySha256 in ${pinnedKeyPath}`,
  );
}

export function resolveExpectedPublicKeySha256({
  expectedKeySha256,
  pinnedKeyPath = DEFAULT_PINNED_KEY_PATH,
  env = process.env,
} = {}) {
  if (expectedKeySha256 !== undefined && String(expectedKeySha256).trim() !== "") {
    return normalizeSha256Hex(expectedKeySha256, "--expected-key-sha256");
  }
  const envExpected =
    typeof env.OMEGA_RELEASE_SIGNING_KEY_SHA256 === "string"
      ? env.OMEGA_RELEASE_SIGNING_KEY_SHA256.trim()
      : "";
  if (envExpected !== "") {
    return normalizeSha256Hex(envExpected, "OMEGA_RELEASE_SIGNING_KEY_SHA256");
  }
  const pinned = loadPinnedPublicKeySha256(pinnedKeyPath);
  if (pinned !== null) {
    return pinned;
  }
  throw new Error(
    "Missing out-of-band trust anchor: provide --expected-key-sha256 (or OMEGA_RELEASE_SIGNING_KEY_SHA256), or pin pinnedPublicKeySha256 in scripts/release/release-signing-key.json. Refusing to trust an unpinned public key from the release directory.",
  );
}

export function shouldSkipReleaseSigning({
  signingKeyPath,
  allowUnsigned = false,
  env = process.env,
} = {}) {
  const requireSigning =
    String(env.REQUIRE_RELEASE_SIGNING ?? "")
      .trim()
      .toLowerCase() === "true";
  const envKey =
    typeof env.RELEASE_SIGNING_PRIVATE_KEY === "string"
      ? env.RELEASE_SIGNING_PRIVATE_KEY.trim()
      : "";
  const hasExplicitKey = signingKeyPath !== undefined || envKey !== "";
  if (hasExplicitKey) {
    return false;
  }
  return Boolean(allowUnsigned) && !requireSigning;
}

function loadSigningKeys({ signingKeyPath, allowEphemeralKey, env = process.env }) {
  const envKey =
    typeof env.RELEASE_SIGNING_PRIVATE_KEY === "string"
      ? env.RELEASE_SIGNING_PRIVATE_KEY.trim()
      : "";

  if (signingKeyPath !== undefined) {
    if (!existsSync(signingKeyPath)) {
      throw new Error(`Signing private key not found: ${signingKeyPath}`);
    }
    const privateKey = createPrivateKey(readFileSync(signingKeyPath, "utf8"));
    const publicKeyPem = createPublicKey(privateKey)
      .export({ type: "spki", format: "pem" })
      .toString();
    return { privateKey, publicKeyPem };
  }

  if (envKey !== "") {
    const privateKey = createPrivateKey(envKey);
    const publicKeyPem = createPublicKey(privateKey)
      .export({ type: "spki", format: "pem" })
      .toString();
    return { privateKey, publicKeyPem };
  }

  if (!allowEphemeralKey) {
    throw new Error(
      "No signing private key configured (pass --signing-key or set RELEASE_SIGNING_PRIVATE_KEY; --allow-ephemeral-key is reserved for local/test dry runs).",
    );
  }

  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  return { privateKey, publicKeyPem };
}

export function signFile(targetPath, privateKey, sigPath) {
  const payload = readFileSync(targetPath);
  const signature = sign(null, payload, privateKey);
  writeFileSync(sigPath, `${signature.toString("base64")}\n`, "utf8");
}

export function verifyFileSignature(targetPath, publicKeyPem, sigPath) {
  if (!existsSync(sigPath)) {
    throw new Error(`Missing detached signature: ${sigPath}`);
  }
  const encoded = readFileSync(sigPath, "utf8").trim();
  if (encoded === "" || !/^[A-Za-z0-9+/=]+$/u.test(encoded)) {
    throw new Error(`Malformed base64 signature in ${sigPath}`);
  }
  const sigBytes = Buffer.from(encoded, "base64");
  if (sigBytes.length !== 64) {
    throw new Error(`Unexpected Ed25519 signature length in ${sigPath}: ${sigBytes.length}`);
  }
  const publicKey = createPublicKey(publicKeyPem);
  const payload = readFileSync(targetPath);
  if (!verify(null, payload, publicKey, sigBytes)) {
    throw new Error(`Detached signature verification failed for ${path.basename(targetPath)}`);
  }
}

export function buildCycloneDxSbom({
  archivePath,
  archiveSha256,
  version,
  repository,
  commit,
  packageName = "@future-agi/omega",
  sourceSbomPath,
  timestamp = new Date().toISOString(),
}) {
  const filename = path.basename(archivePath);
  const encodedPkg = packageName.startsWith("@") ? `%40${packageName.slice(1)}` : packageName;
  const purl = `pkg:npm/${encodedPkg}@${version}`;

  let components = [];
  if (sourceSbomPath !== undefined && existsSync(sourceSbomPath)) {
    const sourceSbom = JSON.parse(readFileSync(sourceSbomPath, "utf8"));
    if (Array.isArray(sourceSbom.components)) {
      components = sourceSbom.components;
    }
  }

  return {
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    serialNumber: contentUuid(`omega-cli-sbom:${filename}:${version}:${archiveSha256}`),
    version: 1,
    metadata: {
      timestamp,
      component: {
        type: "application",
        "bom-ref": purl,
        name: filename,
        version,
        purl,
        licenses: [{ license: { id: "Apache-2.0" } }],
        hashes: [{ alg: "SHA-256", content: archiveSha256 }],
        externalReferences: [
          {
            type: "vcs",
            url: `https://github.com/${repository}.git`,
            comment: `git commit ${commit}`,
          },
        ],
      },
    },
    components,
  };
}

export function buildSlsaProvenance({
  archivePath,
  archiveSha256,
  tag,
  version,
  repository,
  commit,
  workflowRef,
  invocationId,
  timestamp = new Date().toISOString(),
}) {
  const filename = path.basename(archivePath);
  return {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject: [
      {
        name: filename,
        digest: { sha256: archiveSha256 },
      },
    ],
    predicateType: SLSA_PROVENANCE_V1,
    predicate: {
      buildDefinition: {
        buildType: CLI_PROVENANCE_BUILD_TYPE,
        externalParameters: {
          repository: `https://github.com/${repository}`,
          tag,
          version,
          artifact: filename,
        },
        resolvedDependencies: [
          {
            uri: `git+https://github.com/${repository}@refs/tags/${tag}`,
            digest: { gitCommit: commit },
          },
        ],
      },
      runDetails: {
        builder: {
          id: `https://github.com/${workflowRef}`,
        },
        metadata: {
          invocationId,
          startedOn: timestamp,
          finishedOn: timestamp,
        },
      },
    },
  };
}

function appendExtraChecksums(checksumEntries, extraChecksums) {
  const seenNames = new Set(checksumEntries.map(([, name]) => name));
  for (const extraPath of extraChecksums) {
    if (!existsSync(extraPath)) {
      throw new Error(`Extra checksum target not found: ${extraPath}`);
    }
    const extraName = path.basename(extraPath);
    if (seenNames.has(extraName)) continue;
    seenNames.add(extraName);
    checksumEntries.push([sha256File(extraPath), extraName]);
  }
}

export function generateCliArchiveProvenance({
  archivePath,
  outDir,
  tag,
  version,
  commit,
  repository = "future-agi/omega",
  packageName = "@future-agi/omega",
  sourceSbomPath,
  extraChecksums = [],
  signingKeyPath,
  allowEphemeralKey = false,
  allowUnsigned = false,
  env = process.env,
}) {
  if (!existsSync(archivePath)) {
    throw new Error(`Release archive not found: ${archivePath}`);
  }
  mkdirSync(outDir, { recursive: true });

  const filename = path.basename(archivePath);
  const archiveSha256 = sha256File(archivePath);
  const archiveSize = statSync(archivePath).size;

  const sbomFilename = `${filename}.sbom.cdx.json`;
  const sbomPath = path.join(outDir, sbomFilename);
  const sbomObj = buildCycloneDxSbom({
    archivePath,
    archiveSha256,
    version,
    repository,
    commit,
    packageName,
    sourceSbomPath,
  });
  writeFileSync(sbomPath, `${JSON.stringify(sbomObj, null, 2)}\n`, "utf8");

  const workflowRef =
    env.GITHUB_WORKFLOW_REF || `${repository}/.github/workflows/publish.yml@refs/heads/main`;
  const invocationId = env.GITHUB_RUN_ID || `local-${commit.slice(0, 12)}`;

  const provFilename = `${filename}.intoto.jsonl`;
  const provPath = path.join(outDir, provFilename);
  const provObj = buildSlsaProvenance({
    archivePath,
    archiveSha256,
    tag,
    version,
    repository,
    commit,
    workflowRef,
    invocationId,
  });
  writeFileSync(provPath, `${JSON.stringify(provObj)}\n`, "utf8");

  const metaFilename = "release-metadata.json";
  const metaPath = path.join(outDir, metaFilename);
  const sumsFilename = "SHA256SUMS.txt";
  const sumsPath = path.join(outDir, sumsFilename);

  if (shouldSkipReleaseSigning({ signingKeyPath, allowUnsigned, env })) {
    const metadata = {
      schema_version: "1.1",
      signed: false,
      tag,
      version,
      package: packageName,
      repository,
      commit,
      public_key: null,
      public_key_sha256: null,
      checksums_file: sumsFilename,
      checksums_signature: null,
      metadata_signature: null,
      artifacts: [
        {
          filename,
          sha256: archiveSha256,
          size_bytes: archiveSize,
          signature: null,
          provenance: provFilename,
          provenance_signature: null,
          sbom: sbomFilename,
          sbom_signature: null,
        },
      ],
      verification: {
        command: `node scripts/release/cli-archive-provenance.mjs verify --archive ./${filename} --out-dir . --expected-key-sha256 <pinned-public-key-sha256>`,
        checksum_command: "sha256sum -c SHA256SUMS.txt",
        docs: "docs/maintainers/release-verification.md",
      },
    };
    writeFileSync(metaPath, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");

    const checksumEntries = [
      [archiveSha256, filename],
      [sha256File(provPath), provFilename],
      [sha256File(sbomPath), sbomFilename],
      [sha256File(metaPath), metaFilename],
    ];
    appendExtraChecksums(checksumEntries, extraChecksums);
    writeFileSync(
      sumsPath,
      `${checksumEntries.map(([digest, name]) => `${digest}  ${name}`).join("\n")}\n`,
      "utf8",
    );

    return {
      signed: false,
      metaPath,
      metaSigPath: null,
      sumsPath,
      sumsSigPath: null,
      pubKeyPath: null,
      pubKeySha256: null,
      sigPath: null,
      provPath,
      provSigPath: null,
      sbomPath,
      sbomSigPath: null,
    };
  }

  const { privateKey, publicKeyPem } = loadSigningKeys({ signingKeyPath, allowEphemeralKey, env });
  const pubKeyFilename = "release-signing-public.pem";
  const pubKeyPath = path.join(outDir, pubKeyFilename);
  writeFileSync(pubKeyPath, publicKeyPem, "utf8");
  const pubKeySha256 = sha256File(pubKeyPath);

  const sigFilename = `${filename}.sig`;
  const sigPath = path.join(outDir, sigFilename);
  const provSigFilename = `${provFilename}.sig`;
  const provSigPath = path.join(outDir, provSigFilename);
  const sbomSigFilename = `${sbomFilename}.sig`;
  const sbomSigPath = path.join(outDir, sbomSigFilename);
  const metaSigFilename = `${metaFilename}.sig`;
  const metaSigPath = path.join(outDir, metaSigFilename);
  const sumsSigFilename = `${sumsFilename}.sig`;
  const sumsSigPath = path.join(outDir, sumsSigFilename);

  signFile(archivePath, privateKey, sigPath);
  signFile(provPath, privateKey, provSigPath);
  signFile(sbomPath, privateKey, sbomSigPath);

  const metadata = {
    schema_version: "1.1",
    signed: true,
    tag,
    version,
    package: packageName,
    repository,
    commit,
    public_key: pubKeyFilename,
    public_key_sha256: pubKeySha256,
    checksums_file: sumsFilename,
    checksums_signature: sumsSigFilename,
    metadata_signature: metaSigFilename,
    artifacts: [
      {
        filename,
        sha256: archiveSha256,
        size_bytes: archiveSize,
        signature: sigFilename,
        provenance: provFilename,
        provenance_signature: provSigFilename,
        sbom: sbomFilename,
        sbom_signature: sbomSigFilename,
      },
    ],
    verification: {
      command: `node scripts/release/cli-archive-provenance.mjs verify --archive ./${filename} --out-dir . --public-key ./${pubKeyFilename} --expected-key-sha256 <pinned-public-key-sha256>`,
      checksum_command: "sha256sum -c SHA256SUMS.txt",
      openssl_command: `printf '%s  ${pubKeyFilename}\\n' "<pinned-public-key-sha256>" | sha256sum -c - && base64 -d ${sigFilename} > /tmp/${filename}.sig.bin && openssl pkeyutl -verify -pubin -inkey ${pubKeyFilename} -rawin -in ${filename} -sigfile /tmp/${filename}.sig.bin`,
      docs: "docs/maintainers/release-verification.md",
    },
  };
  writeFileSync(metaPath, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
  signFile(metaPath, privateKey, metaSigPath);

  const checksumEntries = [
    [archiveSha256, filename],
    [sha256File(sigPath), sigFilename],
    [sha256File(provPath), provFilename],
    [sha256File(provSigPath), provSigFilename],
    [sha256File(sbomPath), sbomFilename],
    [sha256File(sbomSigPath), sbomSigFilename],
    [pubKeySha256, pubKeyFilename],
    [sha256File(metaPath), metaFilename],
    [sha256File(metaSigPath), metaSigFilename],
  ];
  appendExtraChecksums(checksumEntries, extraChecksums);

  writeFileSync(
    sumsPath,
    `${checksumEntries.map(([digest, name]) => `${digest}  ${name}`).join("\n")}\n`,
    "utf8",
  );
  signFile(sumsPath, privateKey, sumsSigPath);

  return {
    signed: true,
    metaPath,
    metaSigPath,
    sumsPath,
    sumsSigPath,
    pubKeyPath,
    pubKeySha256,
    sigPath,
    provPath,
    provSigPath,
    sbomPath,
    sbomSigPath,
  };
}

function parseSha256Sums(sumsPath) {
  const sumsMap = new Map();
  const lines = readFileSync(sumsPath, "utf8").split(/\r?\n/u);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line === "") continue;
    const match = /^([0-9a-f]{64})\s+(.+)$/u.exec(line);
    if (match === null) {
      throw new Error(`Malformed SHA256SUMS line: ${line}`);
    }
    sumsMap.set(match[2].trim(), match[1]);
  }
  return sumsMap;
}

export function verifyCliArchiveProvenance({
  archivePath,
  outDir,
  publicKeyPath,
  expectedKeySha256,
  pinnedKeyPath = DEFAULT_PINNED_KEY_PATH,
  env = process.env,
}) {
  // Fail closed unless an out-of-band trust anchor is provided or pinned in the repository.
  const pinnedSha256 = resolveExpectedPublicKeySha256({
    expectedKeySha256,
    pinnedKeyPath,
    env,
  });

  const metaPath = path.join(outDir, "release-metadata.json");
  const metaSigPath = path.join(outDir, "release-metadata.json.sig");
  const sumsPath = path.join(outDir, "SHA256SUMS.txt");
  const sumsSigPath = path.join(outDir, "SHA256SUMS.txt.sig");
  if (!existsSync(metaPath)) throw new Error(`Missing release metadata file: ${metaPath}`);
  if (!existsSync(metaSigPath))
    throw new Error(`Missing release metadata signature: ${metaSigPath}`);
  if (!existsSync(sumsPath)) throw new Error(`Missing checksums manifest: ${sumsPath}`);
  if (!existsSync(sumsSigPath)) throw new Error(`Missing checksums signature: ${sumsSigPath}`);
  if (!existsSync(archivePath)) throw new Error(`Archive not found: ${archivePath}`);

  const resolvedPubPath = publicKeyPath ?? path.join(outDir, "release-signing-public.pem");
  if (!existsSync(resolvedPubPath)) {
    throw new Error(`Missing public signing key: ${resolvedPubPath}`);
  }

  const actualPubSha = sha256File(resolvedPubPath);
  if (actualPubSha !== pinnedSha256) {
    throw new Error(
      `Public signing key SHA-256 mismatch against out-of-band trust anchor: expected ${pinnedSha256}, got ${actualPubSha}`,
    );
  }
  const pubKeyPem = readFileSync(resolvedPubPath, "utf8");

  // Verify the detached signatures on SHA256SUMS.txt and release-metadata.json BEFORE trusting their contents.
  verifyFileSignature(sumsPath, pubKeyPem, sumsSigPath);
  verifyFileSignature(metaPath, pubKeyPem, metaSigPath);

  const meta = JSON.parse(readFileSync(metaPath, "utf8"));
  if (meta.signed === false) {
    throw new Error("release-metadata.json indicates an unsigned release bundle");
  }
  if (typeof meta.public_key_sha256 !== "string" || actualPubSha !== meta.public_key_sha256) {
    throw new Error("Public key SHA-256 does not match release-metadata.json");
  }
  if (meta.checksums_signature !== path.basename(sumsSigPath)) {
    throw new Error(
      `Unexpected checksums_signature in release-metadata.json: ${String(meta.checksums_signature)}`,
    );
  }
  if (meta.metadata_signature !== path.basename(metaSigPath)) {
    throw new Error(
      `Unexpected metadata_signature in release-metadata.json: ${String(meta.metadata_signature)}`,
    );
  }

  const sumsMap = parseSha256Sums(sumsPath);
  if (sumsMap.get(path.basename(metaPath)) !== sha256File(metaPath)) {
    throw new Error("SHA256SUMS mismatch for release-metadata.json");
  }
  if (sumsMap.get(path.basename(metaSigPath)) !== sha256File(metaSigPath)) {
    throw new Error("SHA256SUMS mismatch for release-metadata.json.sig");
  }
  if (sumsMap.get(path.basename(resolvedPubPath)) !== actualPubSha) {
    throw new Error(`SHA256SUMS mismatch for ${path.basename(resolvedPubPath)}`);
  }

  const artifacts = Array.isArray(meta.artifacts) ? meta.artifacts : [];
  const filename = path.basename(archivePath);
  const entry = artifacts.find(
    (item) => item !== null && typeof item === "object" && item.filename === filename,
  );
  if (entry === undefined) {
    throw new Error(`Archive ${filename} is not listed in release-metadata.json`);
  }

  const actualDigest = sha256File(archivePath);
  if (actualDigest !== entry.sha256) {
    throw new Error(
      `Digest mismatch for ${filename}: expected ${entry.sha256}, got ${actualDigest}`,
    );
  }
  if (sumsMap.get(filename) !== actualDigest) {
    throw new Error(`SHA256SUMS mismatch for ${filename}`);
  }

  const sbomPath = path.join(outDir, String(entry.sbom));
  if (!existsSync(sbomPath)) throw new Error(`Missing SBOM file for ${filename}: ${sbomPath}`);
  if (sumsMap.get(path.basename(sbomPath)) !== sha256File(sbomPath)) {
    throw new Error(`SHA256SUMS mismatch for SBOM ${path.basename(sbomPath)}`);
  }
  const sbom = JSON.parse(readFileSync(sbomPath, "utf8"));
  if (sbom.bomFormat !== "CycloneDX") {
    throw new Error(
      `Unexpected SBOM format in ${path.basename(sbomPath)}: ${String(sbom.bomFormat)}`,
    );
  }
  if (typeof sbom.serialNumber !== "string" || !CYCLONEDX_SERIAL_RE.test(sbom.serialNumber)) {
    throw new Error(
      `Invalid CycloneDX serialNumber in ${path.basename(sbomPath)}: ${String(sbom.serialNumber)}`,
    );
  }
  const sbomHashes = sbom.metadata?.component?.hashes;
  const sbomSha = Array.isArray(sbomHashes)
    ? sbomHashes.find((h) => h?.alg === "SHA-256")?.content
    : undefined;
  if (sbomSha !== actualDigest) {
    throw new Error(
      `SBOM digest mismatch for ${filename}: expected ${actualDigest}, got ${String(sbomSha)}`,
    );
  }

  const provPath = path.join(outDir, String(entry.provenance));
  if (!existsSync(provPath))
    throw new Error(`Missing provenance file for ${filename}: ${provPath}`);
  if (sumsMap.get(path.basename(provPath)) !== sha256File(provPath)) {
    throw new Error(`SHA256SUMS mismatch for provenance ${path.basename(provPath)}`);
  }
  const prov = JSON.parse(readFileSync(provPath, "utf8").trim());
  if (prov._type !== IN_TOTO_STATEMENT_TYPE || prov.predicateType !== SLSA_PROVENANCE_V1) {
    throw new Error(`Invalid provenance statement schema in ${path.basename(provPath)}`);
  }
  const subjects = Array.isArray(prov.subject) ? prov.subject : [];
  const hasSubject = subjects.some(
    (s) => s?.name === filename && s?.digest?.sha256 === actualDigest,
  );
  if (!hasSubject) {
    throw new Error(`Provenance subject digest mismatch for ${filename}`);
  }

  const sigPath = path.join(outDir, String(entry.signature));
  const provSigPath = path.join(outDir, String(entry.provenance_signature));
  const sbomSigPath = path.join(outDir, String(entry.sbom_signature));
  for (const signed of [sigPath, provSigPath, sbomSigPath]) {
    if (!existsSync(signed)) throw new Error(`Missing signature file: ${signed}`);
    if (sumsMap.get(path.basename(signed)) !== sha256File(signed)) {
      throw new Error(`SHA256SUMS mismatch for signature ${path.basename(signed)}`);
    }
  }

  verifyFileSignature(archivePath, pubKeyPem, sigPath);
  verifyFileSignature(provPath, pubKeyPem, provSigPath);
  verifyFileSignature(sbomPath, pubKeyPem, sbomSigPath);

  return {
    verified: true,
    filename,
    sha256: actualDigest,
    publicKeySha256: actualPubSha,
    tag: meta.tag,
    version: meta.version,
  };
}

function main(argv) {
  const [command, ...rest] = argv;
  if (command !== "generate" && command !== "verify") {
    process.stderr.write("usage: cli-archive-provenance.mjs <generate|verify> [options]\n");
    return 2;
  }

  if (command === "generate") {
    const { values } = parseArgs({
      args: rest,
      options: {
        archive: { type: "string" },
        "out-dir": { type: "string" },
        tag: { type: "string" },
        version: { type: "string" },
        commit: { type: "string" },
        repository: {
          type: "string",
          default: process.env.GITHUB_REPOSITORY || "future-agi/omega",
        },
        package: { type: "string", default: "@future-agi/omega" },
        "source-sbom": { type: "string" },
        "extra-checksum": { type: "string", multiple: true, default: [] },
        "signing-key": { type: "string" },
        "allow-ephemeral-key": { type: "boolean", default: false },
        "allow-unsigned": { type: "boolean", default: false },
      },
      strict: true,
    });
    for (const required of ["archive", "out-dir", "tag", "version", "commit"]) {
      if (!values[required]) throw new Error(`Missing required option --${required}`);
    }
    const result = generateCliArchiveProvenance({
      archivePath: values.archive,
      outDir: values["out-dir"],
      tag: values.tag,
      version: values.version,
      commit: values.commit,
      repository: values.repository,
      packageName: values.package,
      sourceSbomPath: values["source-sbom"],
      extraChecksums: values["extra-checksum"],
      signingKeyPath: values["signing-key"],
      allowEphemeralKey: values["allow-ephemeral-key"],
      allowUnsigned: values["allow-unsigned"],
    });
    process.stdout.write(
      `generated Omega CLI release provenance bundle (${result.signed ? "signed" : "unsigned"}): ${result.metaPath}\n`,
    );
    return 0;
  }

  const { values } = parseArgs({
    args: rest,
    options: {
      archive: { type: "string" },
      "out-dir": { type: "string" },
      "public-key": { type: "string" },
      "expected-key-sha256": { type: "string" },
      "pinned-key-file": { type: "string" },
    },
    strict: true,
  });
  for (const required of ["archive", "out-dir"]) {
    if (!values[required]) throw new Error(`Missing required option --${required}`);
  }
  const verified = verifyCliArchiveProvenance({
    archivePath: values.archive,
    outDir: values["out-dir"],
    publicKeyPath: values["public-key"],
    expectedKeySha256: values["expected-key-sha256"],
    pinnedKeyPath: values["pinned-key-file"],
  });
  process.stdout.write(
    `verified ${verified.filename} (${verified.sha256.slice(0, 12)}...) with pinned key ${verified.publicKeySha256.slice(0, 12)}... for ${verified.tag} (${verified.version})\n`,
  );
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
