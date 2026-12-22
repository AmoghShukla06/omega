# Omega CLI Release Artifact Verification (Signatures, SBOM & Provenance)

Every standalone Omega CLI GitHub Release built by `.github/workflows/publish.yml` generates and verifies supply-chain verification assets alongside `omega-cli-<version>.tar.gz` before uploading the GitHub Release.

## Signing status and out-of-band trust anchor

Release signing uses a **long-lived Ed25519 keypair** whose private key is stored in the protected `github-release` GitHub Environment (`RELEASE_SIGNING_PRIVATE_KEY`).

- **Out-of-band trust anchor (`scripts/release/release-signing-key.json`):** `release-signing-public.pem` attached to a GitHub Release is **not** a trust anchor by itself. Anyone with write access to release assets could replace the archive, replace `release-signing-public.pem`, re-sign every file, and rewrite `SHA256SUMS.txt` and `release-metadata.json`. You **must** obtain the expected 64-hex SHA-256 fingerprint of `release-signing-public.pem` out of band from the reviewed git repository (`scripts/release/release-signing-key.json`, field `pinnedPublicKeySha256`) and verify the downloaded `release-signing-public.pem` against that fingerprint **before** checking any signature.
- **Provisioned key and rollout state:** `RELEASE_SIGNING_PRIVATE_KEY` is provisioned in the protected `github-release` GitHub Environment, and the matching SPKI public key is committed at `scripts/release/release-signing-public.pem` with pinned SHA-256 fingerprint `50eb095bb24bf6b7d407f1a614bff020a31de79d652e4cfc39bf749f84730c18` in `scripts/release/release-signing-key.json`. Repository variable `REQUIRE_RELEASE_SIGNING=true` will be enabled only after the next release dry run signs and verifies cleanly end to end; until `REQUIRE_RELEASE_SIGNING=true` is enabled, any run missing the secret emits a `::warning::` annotation and publishes unsigned checksums/SBOM/provenance rather than skipping GitHub Release creation.

## Shipped verification assets (when signed)

- **Detached Ed25519 signatures** (`.sig`, raw 64-byte Ed25519 signatures encoded as base64):
  - `omega-cli-<version>.tar.gz.sig` (standalone CLI archive)
  - `omega-cli-<version>.tar.gz.intoto.jsonl.sig` (SLSA v1.0 provenance statement)
  - `omega-cli-<version>.tar.gz.sbom.cdx.json.sig` (digest-bound CycloneDX 1.5 SBOM)
  - `SHA256SUMS.txt.sig` (checksums manifest)
  - `release-metadata.json.sig` (release metadata manifest)
- **SLSA v1.0 in-toto provenance statement** (`omega-cli-<version>.tar.gz.intoto.jsonl`), binding the exact archive SHA-256 digest to the release tag, git commit, and GitHub Actions workflow.
- **Digest-bound CycloneDX 1.5 SBOM** (`omega-cli-<version>.tar.gz.sbom.cdx.json`), carrying an RFC-4122 UUIDv5 `serialNumber` (`urn:uuid:...`) and the exact archive SHA-256 digest in `metadata.component.hashes`.
- **Signing public key, checksums, and release metadata** (`release-signing-public.pem`, `SHA256SUMS.txt`, and `release-metadata.json`), recording every shipped asset's SHA-256, byte size, public key digest, and verification commands.

Each release run uploads the complete verification bundle both as assets on the GitHub Release `v<version>` and as a GitHub Actions workflow artifact (`omega-cli-release-provenance-v<version>`).

## Clean-Install Verification Steps

1. Read the out-of-band pinned public key SHA-256 fingerprint from the git repository (`scripts/release/release-signing-key.json`, field `pinnedPublicKeySha256`, matching `scripts/release/release-signing-public.pem` and cross-checked against `docs/maintainers/CI-SECURITY.md`):

```bash
EXPECTED_PUBKEY_SHA256="50eb095bb24bf6b7d407f1a614bff020a31de79d652e4cfc39bf749f84730c18"
```

Do **not** copy `EXPECTED_PUBKEY_SHA256` from the downloaded release assets.

2. Download the release archive and verification assets from the GitHub Release for a tag (for example `v1.5.0`):

```bash
VERSION=1.5.0
gh release download "v${VERSION}" \
  --repo future-agi/omega \
  --dir ./omega-release
```

3. Verify the downloaded `release-signing-public.pem` against the out-of-band pinned SHA-256 fingerprint **first**. Stop immediately if this check fails:

```bash
printf '%s  ./omega-release/release-signing-public.pem\n' "${EXPECTED_PUBKEY_SHA256}" | sha256sum -c -
```

4. Verify the detached Ed25519 signatures for `SHA256SUMS.txt`, `release-metadata.json`, the CLI archive, SLSA provenance statement, and CycloneDX SBOM using the pinned `release-signing-public.pem` and standalone `openssl` (no repository checkout required):

```bash
VERSION=1.5.0
for target in \
  "SHA256SUMS.txt" \
  "release-metadata.json" \
  "omega-cli-${VERSION}.tar.gz" \
  "omega-cli-${VERSION}.tar.gz.intoto.jsonl" \
  "omega-cli-${VERSION}.tar.gz.sbom.cdx.json"; do
  base64 -d "./omega-release/${target}.sig" > "/tmp/${target}.sig.bin"
  openssl pkeyutl -verify -pubin \
    -inkey ./omega-release/release-signing-public.pem \
    -rawin \
    -in "./omega-release/${target}" \
    -sigfile "/tmp/${target}.sig.bin"
done
```

5. Verify every checksum in the now-signature-verified `SHA256SUMS.txt`:

```bash
(cd ./omega-release && sha256sum -c SHA256SUMS.txt)
```

6. Alternatively, run the repository verifier script to check the out-of-band pinned key fingerprint, `SHA256SUMS.txt.sig`, `release-metadata.json.sig`, checksums, CycloneDX 1.5 SBOM digest binding, SLSA v1.0 provenance subject digest, and all archive detached Ed25519 signatures in one command (`verify` fails closed if neither `--expected-key-sha256`, `OMEGA_RELEASE_SIGNING_KEY_SHA256`, nor a non-null `pinnedPublicKeySha256` in `scripts/release/release-signing-key.json` is present):

```bash
VERSION=1.5.0
node scripts/release/cli-archive-provenance.mjs verify \
  --archive "./omega-release/omega-cli-${VERSION}.tar.gz" \
  --out-dir ./omega-release \
  --public-key ./omega-release/release-signing-public.pem \
  --expected-key-sha256 "${EXPECTED_PUBKEY_SHA256}"
```

7. Extract and run the verified standalone Omega CLI archive:

```bash
VERSION=1.5.0
mkdir -p ./omega-cli-extract
tar -xzf "./omega-release/omega-cli-${VERSION}.tar.gz" -C ./omega-cli-extract
node ./omega-cli-extract/package/omega-launch.cjs --version
```

## Security boundary

When `release-signing-public.pem` is verified against the out-of-band pinned fingerprint from `scripts/release/release-signing-key.json` (or `--expected-key-sha256`), verification fails closed if any byte of `SHA256SUMS.txt`, `release-metadata.json`, the CLI archive, the CycloneDX SBOM, the SLSA provenance statement, any detached signature, or `release-signing-public.pem` has been modified or replaced with an attacker-generated keypair. Verification protects against release-asset tampering **only** when the signing key fingerprint is checked out of band.
