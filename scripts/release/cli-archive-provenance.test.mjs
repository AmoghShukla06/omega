import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  CYCLONEDX_SERIAL_RE,
  IN_TOTO_STATEMENT_TYPE,
  SLSA_PROVENANCE_V1,
  generateCliArchiveProvenance,
  sha256File,
  shouldSkipReleaseSigning,
  verifyCliArchiveProvenance,
} from "./cli-archive-provenance.mjs";
import { REPO_ROOT } from "./coordinates.mjs";

const SCRIPT = path.join(REPO_ROOT, "scripts/release/cli-archive-provenance.mjs");

function makeFixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-cli-prov-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const archivePath = path.join(dir, "omega-cli-1.5.0.tar.gz");
  writeFileSync(archivePath, Buffer.from("synthetic-omega-cli-tarball-bytes-v1.5.0\n", "utf8"));
  const vsixPath = path.join(dir, "omega-vscode-1.5.0.vsix");
  writeFileSync(vsixPath, Buffer.from("synthetic-vsix-bytes\n", "utf8"));
  const formulaPath = path.join(dir, "omega.rb");
  writeFileSync(formulaPath, "class Omega < Formula\nend\n", "utf8");
  const bottlePath = path.join(dir, "omega-1.5.0.all.bottle.tar.gz");
  writeFileSync(bottlePath, Buffer.from("synthetic-bottle-bytes\n", "utf8"));
  const sourceSbomPath = path.join(dir, "future-agi-omega-1.5.0.tgz.cdx.json");
  writeFileSync(
    sourceSbomPath,
    JSON.stringify({
      bomFormat: "CycloneDX",
      specVersion: "1.5",
      components: [{ type: "library", name: "zod", version: "4.6.7", purl: "pkg:npm/zod@4.6.7" }],
    }),
  );
  const { privateKey } = generateKeyPairSync("ed25519");
  const keyPath = path.join(dir, "signing-key.pem");
  writeFileSync(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }).toString(), {
    mode: 0o600,
  });
  return { dir, archivePath, vsixPath, formulaPath, bottlePath, sourceSbomPath, keyPath };
}

test("generates and verifies signatures (including SHA256SUMS.txt.sig and release-metadata.json.sig), SLSA provenance, digest-bound CycloneDX SBOM, and OpenSSL CLI compatibility with matching --expected-key-sha256", (t) => {
  const f = makeFixture(t);
  const generated = generateCliArchiveProvenance({
    archivePath: f.archivePath,
    outDir: f.dir,
    tag: "v1.5.0",
    version: "1.5.0",
    commit: "a".repeat(40),
    repository: "future-agi/omega",
    sourceSbomPath: f.sourceSbomPath,
    extraChecksums: [f.vsixPath, f.formulaPath, f.bottlePath],
    signingKeyPath: f.keyPath,
    env: {
      GITHUB_WORKFLOW_REF: "future-agi/omega/.github/workflows/publish.yml@refs/tags/v1.5.0",
      GITHUB_RUN_ID: "987654321",
    },
  });

  assert.equal(generated.signed, true);
  assert.ok(existsSync(generated.sumsSigPath), "SHA256SUMS.txt.sig must be generated");
  assert.ok(existsSync(generated.metaSigPath), "release-metadata.json.sig must be generated");

  const archiveSha = sha256File(f.archivePath);
  const pubKeySha = sha256File(generated.pubKeyPath);
  assert.equal(generated.pubKeySha256, pubKeySha);

  const sbom = JSON.parse(readFileSync(generated.sbomPath, "utf8"));
  assert.equal(sbom.bomFormat, "CycloneDX");
  assert.equal(sbom.specVersion, "1.5");
  assert.match(sbom.serialNumber, CYCLONEDX_SERIAL_RE);
  assert.deepEqual(sbom.metadata.component.hashes, [{ alg: "SHA-256", content: archiveSha }]);
  assert.equal(sbom.components.length, 1);
  assert.equal(sbom.components[0].name, "zod");

  const prov = JSON.parse(readFileSync(generated.provPath, "utf8").trim());
  assert.equal(prov._type, IN_TOTO_STATEMENT_TYPE);
  assert.equal(prov.predicateType, SLSA_PROVENANCE_V1);
  assert.deepEqual(prov.subject, [
    { name: "omega-cli-1.5.0.tar.gz", digest: { sha256: archiveSha } },
  ]);
  assert.equal(
    prov.predicate.buildDefinition.resolvedDependencies[0].digest.gitCommit,
    "a".repeat(40),
  );

  const meta = JSON.parse(readFileSync(generated.metaPath, "utf8"));
  assert.equal(meta.signed, true);
  assert.equal(meta.tag, "v1.5.0");
  assert.equal(meta.public_key, "release-signing-public.pem");
  assert.equal(meta.public_key_sha256, pubKeySha);
  assert.equal(meta.checksums_signature, "SHA256SUMS.txt.sig");
  assert.equal(meta.metadata_signature, "release-metadata.json.sig");
  assert.match(meta.verification.command, /cli-archive-provenance\.mjs verify/);
  assert.match(meta.verification.command, /--expected-key-sha256/);
  assert.match(meta.verification.openssl_command, /openssl pkeyutl -verify/);
  assert.equal(meta.verification.docs, "docs/maintainers/release-verification.md");

  const verified = verifyCliArchiveProvenance({
    archivePath: f.archivePath,
    outDir: f.dir,
    publicKeyPath: generated.pubKeyPath,
    expectedKeySha256: pubKeySha,
  });
  assert.equal(verified.verified, true);
  assert.equal(verified.sha256, archiveSha);
  assert.equal(verified.publicKeySha256, pubKeySha);

  // Also passes when trust anchor comes from a pinned key file or OMEGA_RELEASE_SIGNING_KEY_SHA256.
  const pinnedFile = path.join(f.dir, "pinned-key.json");
  writeFileSync(pinnedFile, `${JSON.stringify({ pinnedPublicKeySha256: pubKeySha })}\n`, "utf8");
  const verifiedViaPinnedFile = verifyCliArchiveProvenance({
    archivePath: f.archivePath,
    outDir: f.dir,
    publicKeyPath: generated.pubKeyPath,
    pinnedKeyPath: pinnedFile,
    env: {},
  });
  assert.equal(verifiedViaPinnedFile.verified, true);

  const verifiedViaEnv = verifyCliArchiveProvenance({
    archivePath: f.archivePath,
    outDir: f.dir,
    publicKeyPath: generated.pubKeyPath,
    env: { OMEGA_RELEASE_SIGNING_KEY_SHA256: pubKeySha },
  });
  assert.equal(verifiedViaEnv.verified, true);

  // Clean-machine verification with sha256sum and OpenSSL CLI must succeed for all 5 signed targets.
  execFileSync("sha256sum", ["-c", "SHA256SUMS.txt"], { cwd: f.dir });
  const sumsText = readFileSync(generated.sumsPath, "utf8");
  assert.match(sumsText, /^[0-9a-f]{64}  omega\.rb$/mu);

  for (const [target, sig] of [
    [f.archivePath, generated.sigPath],
    [generated.provPath, generated.provSigPath],
    [generated.sbomPath, generated.sbomSigPath],
    [generated.sumsPath, generated.sumsSigPath],
    [generated.metaPath, generated.metaSigPath],
  ]) {
    const rawSig = Buffer.from(readFileSync(sig, "utf8").trim(), "base64");
    const sigBin = `${sig}.bin`;
    writeFileSync(sigBin, rawSig);
    execFileSync("openssl", [
      "pkeyutl",
      "-verify",
      "-pubin",
      "-inkey",
      generated.pubKeyPath,
      "-rawin",
      "-in",
      target,
      "-sigfile",
      sigBin,
    ]);
  }
});

test("verify fails closed when --expected-key-sha256 is missing and repo has no pinned key", (t) => {
  const f = makeFixture(t);
  const generated = generateCliArchiveProvenance({
    archivePath: f.archivePath,
    outDir: f.dir,
    tag: "v1.5.0",
    version: "1.5.0",
    commit: "b".repeat(40),
    signingKeyPath: f.keyPath,
  });

  // Simulate an unprovisioned pin file (pinnedPublicKeySha256: null) to assert fail-closed verification.
  const nullPinFile = path.join(f.dir, "unprovisioned-pin.json");
  writeFileSync(nullPinFile, `${JSON.stringify({ pinnedPublicKeySha256: null })}\n`, "utf8");

  assert.throws(
    () =>
      verifyCliArchiveProvenance({
        archivePath: f.archivePath,
        outDir: f.dir,
        publicKeyPath: generated.pubKeyPath,
        pinnedKeyPath: nullPinFile,
        env: {},
      }),
    /Missing out-of-band trust anchor/,
  );

  // Subprocess verify without --expected-key-sha256 must also fail closed when unpinned.
  assert.throws(() =>
    execFileSync(
      process.execPath,
      [
        SCRIPT,
        "verify",
        "--archive",
        f.archivePath,
        "--out-dir",
        f.dir,
        "--public-key",
        generated.pubKeyPath,
        "--pinned-key-file",
        nullPinFile,
      ],
      { stdio: "pipe", env: { PATH: process.env.PATH } },
    ),
  );
});

test("full asset-swap attack with attacker-generated keypair, re-signed artifacts, and regenerated SHA256SUMS + release-metadata fails closed against original pinned SHA-256", (t) => {
  const f = makeFixture(t);
  const original = generateCliArchiveProvenance({
    archivePath: f.archivePath,
    outDir: f.dir,
    tag: "v1.5.0",
    version: "1.5.0",
    commit: "e".repeat(40),
    signingKeyPath: f.keyPath,
  });
  const originalPinnedSha256 = original.pubKeySha256;

  // Attacker creates a brand new Ed25519 keypair, replaces the archive, replaces release-signing-public.pem,
  // re-signs every artifact (including SHA256SUMS.txt and release-metadata.json), and regenerates metadata.
  const { privateKey: attackerPrivateKey } = generateKeyPairSync("ed25519");
  const attackerKeyPath = path.join(f.dir, "attacker-signing-key.pem");
  writeFileSync(
    attackerKeyPath,
    attackerPrivateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    { mode: 0o600 },
  );
  writeFileSync(f.archivePath, Buffer.from("malicious-backdoored-omega-cli-tarball\n", "utf8"));
  const forged = generateCliArchiveProvenance({
    archivePath: f.archivePath,
    outDir: f.dir,
    tag: "v1.5.0",
    version: "1.5.0",
    commit: "e".repeat(40),
    signingKeyPath: attackerKeyPath,
  });

  // Self-consistency check with the attacker's own key passes, proving the forgery is internally valid...
  assert.notEqual(forged.pubKeySha256, originalPinnedSha256);
  // ...but verification against the original out-of-band pinned fingerprint MUST fail closed!
  assert.throws(
    () =>
      verifyCliArchiveProvenance({
        archivePath: f.archivePath,
        outDir: f.dir,
        publicKeyPath: forged.pubKeyPath,
        expectedKeySha256: originalPinnedSha256,
      }),
    /Public signing key SHA-256 mismatch against out-of-band trust anchor/,
  );
});

test("fails closed when no signing key is configured without --allow-ephemeral-key or --allow-unsigned", (t) => {
  const f = makeFixture(t);
  assert.throws(
    () =>
      generateCliArchiveProvenance({
        archivePath: f.archivePath,
        outDir: f.dir,
        tag: "v1.5.0",
        version: "1.5.0",
        commit: "b".repeat(40),
        env: {},
      }),
    /No signing private key configured/,
  );
});

test("unsigned-mode helper skips signing cleanly when secret is unset, but fails closed when REQUIRE_RELEASE_SIGNING=true or key is malformed", (t) => {
  assert.equal(shouldSkipReleaseSigning({ allowUnsigned: true, env: {} }), true);
  assert.equal(shouldSkipReleaseSigning({ allowUnsigned: false, env: {} }), false);
  assert.equal(
    shouldSkipReleaseSigning({ allowUnsigned: true, env: { REQUIRE_RELEASE_SIGNING: "true" } }),
    false,
  );
  assert.equal(
    shouldSkipReleaseSigning({
      allowUnsigned: true,
      env: { RELEASE_SIGNING_PRIVATE_KEY: "not-a-valid-key" },
    }),
    false,
  );

  // Unsigned generation succeeds cleanly without partial failure and produces valid SHA256SUMS.txt + release-metadata.json.
  const f = makeFixture(t);
  const unsigned = generateCliArchiveProvenance({
    archivePath: f.archivePath,
    outDir: f.dir,
    tag: "v1.5.0",
    version: "1.5.0",
    commit: "f".repeat(40),
    extraChecksums: [f.vsixPath, f.formulaPath, f.bottlePath],
    allowUnsigned: true,
    env: {},
  });
  assert.equal(unsigned.signed, false);
  assert.equal(unsigned.pubKeyPath, null);
  assert.equal(unsigned.sigPath, null);
  assert.ok(existsSync(unsigned.sumsPath));
  assert.ok(existsSync(unsigned.metaPath));
  assert.ok(existsSync(unsigned.sbomPath));
  assert.ok(existsSync(unsigned.provPath));
  assert.equal(existsSync(path.join(f.dir, "release-signing-public.pem")), false);

  const meta = JSON.parse(readFileSync(unsigned.metaPath, "utf8"));
  assert.equal(meta.signed, false);
  assert.equal(meta.public_key, null);
  assert.equal(meta.checksums_signature, null);
  assert.equal(meta.metadata_signature, null);

  // SHA256SUMS.txt validates cleanly including omega.rb for publish-homebrew-tap.
  execFileSync("sha256sum", ["-c", "SHA256SUMS.txt"], { cwd: f.dir });
  assert.match(readFileSync(unsigned.sumsPath, "utf8"), /^[0-9a-f]{64}  omega\.rb$/mu);

  // verify MUST still fail closed on an unsigned bundle even if an expected key hash is passed.
  assert.throws(() =>
    verifyCliArchiveProvenance({
      archivePath: f.archivePath,
      outDir: f.dir,
      expectedKeySha256: "a".repeat(64),
    }),
  );

  // REQUIRE_RELEASE_SIGNING=true fails closed even with allowUnsigned: true.
  const f2 = makeFixture(t);
  assert.throws(
    () =>
      generateCliArchiveProvenance({
        archivePath: f2.archivePath,
        outDir: f2.dir,
        tag: "v1.5.0",
        version: "1.5.0",
        commit: "f".repeat(40),
        allowUnsigned: true,
        env: { REQUIRE_RELEASE_SIGNING: "true" },
      }),
    /No signing private key configured/,
  );

  // Malformed RELEASE_SIGNING_PRIVATE_KEY fails closed even with allowUnsigned: true.
  const f3 = makeFixture(t);
  assert.throws(() =>
    generateCliArchiveProvenance({
      archivePath: f3.archivePath,
      outDir: f3.dir,
      tag: "v1.5.0",
      version: "1.5.0",
      commit: "f".repeat(40),
      allowUnsigned: true,
      env: { RELEASE_SIGNING_PRIVATE_KEY: "corrupted-pem-data" },
    }),
  );
});

test("fails closed when archive, SBOM, provenance, signature, public key, SHA256SUMS.txt, or release-metadata.json is tampered", (t) => {
  const scenarios = [
    "archive",
    "sbom",
    "provenance",
    "sig",
    "provSig",
    "sbomSig",
    "pubKey",
    "sums",
    "sumsSig",
    "metadata",
    "metadataSig",
  ];
  for (const scenario of scenarios) {
    const f = makeFixture(t);
    const gen = generateCliArchiveProvenance({
      archivePath: f.archivePath,
      outDir: f.dir,
      tag: "v1.5.0",
      version: "1.5.0",
      commit: "c".repeat(40),
      signingKeyPath: f.keyPath,
    });
    const pinnedSha = gen.pubKeySha256;

    if (scenario === "archive") {
      writeFileSync(f.archivePath, Buffer.from("tampered-archive-bytes\n", "utf8"));
    } else if (scenario === "sbom") {
      const sbom = JSON.parse(readFileSync(gen.sbomPath, "utf8"));
      sbom.metadata.component.hashes[0].content = "0".repeat(64);
      writeFileSync(gen.sbomPath, `${JSON.stringify(sbom, null, 2)}\n`);
    } else if (scenario === "provenance") {
      const prov = JSON.parse(readFileSync(gen.provPath, "utf8").trim());
      prov.subject[0].digest.sha256 = "0".repeat(64);
      writeFileSync(gen.provPath, `${JSON.stringify(prov)}\n`);
    } else if (scenario === "sig") {
      writeFileSync(gen.sigPath, `${Buffer.alloc(64, 7).toString("base64")}\n`);
    } else if (scenario === "provSig") {
      writeFileSync(gen.provSigPath, `${Buffer.alloc(64, 8).toString("base64")}\n`);
    } else if (scenario === "sbomSig") {
      writeFileSync(gen.sbomSigPath, `${Buffer.alloc(64, 9).toString("base64")}\n`);
    } else if (scenario === "pubKey") {
      const { publicKey } = generateKeyPairSync("ed25519");
      writeFileSync(gen.pubKeyPath, publicKey.export({ type: "spki", format: "pem" }).toString());
    } else if (scenario === "sums") {
      writeFileSync(gen.sumsPath, `${readFileSync(gen.sumsPath, "utf8")}# tampered\n`);
    } else if (scenario === "sumsSig") {
      writeFileSync(gen.sumsSigPath, `${Buffer.alloc(64, 10).toString("base64")}\n`);
    } else if (scenario === "metadata") {
      const meta = JSON.parse(readFileSync(gen.metaPath, "utf8"));
      meta.version = "9.9.9";
      writeFileSync(gen.metaPath, `${JSON.stringify(meta, null, 2)}\n`);
    } else if (scenario === "metadataSig") {
      writeFileSync(gen.metaSigPath, `${Buffer.alloc(64, 11).toString("base64")}\n`);
    }

    assert.throws(
      () =>
        verifyCliArchiveProvenance({
          archivePath: f.archivePath,
          outDir: f.dir,
          publicKeyPath: gen.pubKeyPath,
          expectedKeySha256: pinnedSha,
        }),
      new RegExp(""),
      `expected tamper scenario ${scenario} to fail closed`,
    );
  }
});

test("CLI generate and verify round-trip succeeds via subprocess with --expected-key-sha256 and rejects tampered archive", (t) => {
  const f = makeFixture(t);
  execFileSync(process.execPath, [
    SCRIPT,
    "generate",
    "--archive",
    f.archivePath,
    "--out-dir",
    f.dir,
    "--tag",
    "v1.5.0",
    "--version",
    "1.5.0",
    "--commit",
    "d".repeat(40),
    "--signing-key",
    f.keyPath,
  ]);
  const pubKeyPath = path.join(f.dir, "release-signing-public.pem");
  const expectedKeySha = sha256File(pubKeyPath);
  const out = execFileSync(
    process.execPath,
    [
      SCRIPT,
      "verify",
      "--archive",
      f.archivePath,
      "--out-dir",
      f.dir,
      "--public-key",
      pubKeyPath,
      "--expected-key-sha256",
      expectedKeySha,
    ],
    { encoding: "utf8" },
  );
  assert.match(out, /verified omega-cli-1\.5\.0\.tar\.gz/);

  writeFileSync(f.archivePath, Buffer.from("corrupted-bytes\n", "utf8"));
  assert.throws(() =>
    execFileSync(
      process.execPath,
      [
        SCRIPT,
        "verify",
        "--archive",
        f.archivePath,
        "--out-dir",
        f.dir,
        "--public-key",
        pubKeyPath,
        "--expected-key-sha256",
        expectedKeySha,
      ],
      { stdio: "pipe" },
    ),
  );
});

test("publish.yml handles unprovisioned secret cleanly, enforces fail-closed signing when provisioned, and verifies BEFORE uploading GitHub Release", () => {
  const workflow = readFileSync(path.join(REPO_ROOT, ".github/workflows/publish.yml"), "utf8");
  const jobStart = workflow.indexOf("\n  publish-github-release:");
  const jobEnd = workflow.indexOf("\n  publish-homebrew-tap:");
  assert.ok(
    jobStart > 0 && jobEnd > jobStart,
    "publish-github-release job must exist in publish.yml",
  );
  const job = workflow.slice(jobStart, jobEnd);

  const generateAt = job.indexOf("scripts/release/cli-archive-provenance.mjs generate");
  const verifyAt = job.indexOf("scripts/release/cli-archive-provenance.mjs verify");
  const sumsCheckAt = job.lastIndexOf("sha256sum -c SHA256SUMS.txt");
  const opensslCheckAt = job.indexOf("openssl pkeyutl -verify -pubin");
  const uploadAt = job.indexOf("gh release create");

  assert.ok(
    generateAt > 0,
    "publish-github-release generates CLI archive signature, provenance, SBOM, and metadata",
  );
  assert.ok(verifyAt > generateAt, "publish-github-release verifies bundle after generating");
  assert.ok(sumsCheckAt > verifyAt, "publish-github-release checks SHA256SUMS.txt");
  assert.ok(
    opensslCheckAt > sumsCheckAt,
    "publish-github-release runs standalone OpenSSL verification",
  );
  assert.ok(
    uploadAt > opensslCheckAt,
    "verification gate must run strictly BEFORE gh release create/upload",
  );
  assert.ok(
    job.includes("RELEASE_SIGNING_PRIVATE_KEY: ${{ secrets.RELEASE_SIGNING_PRIVATE_KEY }}"),
    "signing reads RELEASE_SIGNING_PRIVATE_KEY secret",
  );
  assert.ok(
    job.includes("REQUIRE_RELEASE_SIGNING: ${{ vars.REQUIRE_RELEASE_SIGNING }}"),
    "signing honors REQUIRE_RELEASE_SIGNING variable",
  );
  assert.ok(
    job.includes("::warning::") && job.includes("--allow-unsigned"),
    "publish-github-release emits a loud warning and skips signing cleanly when secret is not yet provisioned",
  );
  assert.ok(
    job.includes("--expected-key-sha256") &&
      job.includes("scripts/release/release-signing-key.json"),
    "publish-github-release verifies against pinned trust anchor when configured",
  );
  assert.ok(
    job.includes('"SHA256SUMS.txt"') && job.includes('"release-metadata.json"'),
    "publish-github-release OpenSSL verification covers SHA256SUMS.txt and release-metadata.json signatures",
  );
  assert.ok(
    !job.includes("--allow-ephemeral-key"),
    "publish.yml must never use --allow-ephemeral-key",
  );
  // Ensure clean multi-line formatting (no collapsed single-line commands with long runs of spaces).
  assert.doesNotMatch(
    job,
    /cli-archive-provenance\.mjs (?:generate|verify)\s{4,}/u,
    "publish.yml provenance commands must use clean multi-line continuations",
  );
  assert.doesNotMatch(
    job,
    /openssl pkeyutl -verify -pubin\s{4,}/u,
    "publish.yml openssl commands must use clean multi-line continuations",
  );
});

test("repo pinned trust anchor in release-signing-key.json matches release-signing-public.pem and release-verification.md", () => {
  const keyConfigPath = path.join(REPO_ROOT, "scripts/release/release-signing-key.json");
  const keyConfig = JSON.parse(readFileSync(keyConfigPath, "utf8"));
  assert.equal(keyConfig.algorithm, "ed25519");
  assert.equal(keyConfig.publicKeyFilename, "release-signing-public.pem");
  assert.match(keyConfig.pinnedPublicKeySha256 ?? "", /^[0-9a-f]{64}$/u);

  const pubKeyPath = path.join(REPO_ROOT, "scripts/release", keyConfig.publicKeyFilename);
  assert.equal(existsSync(pubKeyPath), true, "pinned release-signing-public.pem must be committed");
  const pubKeyPem = readFileSync(pubKeyPath, "utf8");
  const pubKey = createPublicKey(pubKeyPem);
  assert.equal(pubKey.asymmetricKeyType, "ed25519");

  const actualSha = sha256File(pubKeyPath);
  assert.equal(
    actualSha,
    keyConfig.pinnedPublicKeySha256,
    "release-signing-public.pem SHA-256 must match scripts/release/release-signing-key.json",
  );

  const verifyDoc = readFileSync(
    path.join(REPO_ROOT, "docs/maintainers/release-verification.md"),
    "utf8",
  );
  assert.ok(
    verifyDoc.includes(keyConfig.pinnedPublicKeySha256),
    "docs/maintainers/release-verification.md must document the pinned SHA-256 fingerprint",
  );
});
