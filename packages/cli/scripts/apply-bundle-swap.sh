#!/bin/sh
# shellcheck shell=sh
#
# apply-bundle-swap.sh — atomically swap a bundle install to an already-downloaded,
# already-sha256-verified tarball. Invoked by `omega update --yes` (see
# packages/cli/src/update/bundle-update.ts); NOT a user-facing command.
#
#   sh apply-bundle-swap.sh <verified-tarball.tgz> <install-dir> <version> [<keep-previous-dir>]
#
# <install-dir> is the directory that holds the running bundle entry
# (omega-launch.cjs + omega.mjs + chunks/). Only install.sh's install is swapped:
# <install dir>/node_modules/@omega/cli beside install.sh's receipt
# <install dir>/.omega-install-owner (packages/cli/src/update/install-owner.ts
# makes the same check before any download). The transaction mirrors install.sh: stage the new
# artifact beside the target, PROVE it runs, then rename the old dir aside and the
# new one into the SAME path — so the `omega` symlink that points into it stays
# valid without repointing. On any failure the previous install is restored.
#
# <version> is the version the release server's manifest named. The staged
# artifact must be that version of the bundle install.sh installs (its thin
# @omega/cli manifest, no registry release identity), or nothing is replaced:
# the sha256 proves the bytes are the published ones, not that they are the
# right artifact, and install.sh only recognises (and uninstalls) its own.
#
# <keep-previous-dir> (optional; `omega update --yes` passes <parent>/.<name>.previous,
# packages/cli/src/update/bundle-rollback.ts) is where the replaced install is kept for
# `omega update rollback`, replacing an older kept copy. It must sit beside <install-dir>.
# Without it, or when keeping fails, the replaced install is deleted; the update stands.
#
# The bundle is self-contained (no runtime deps), so the swap is a plain
# extract + rename; no npm/pnpm/clone is required.
set -eu

die() { printf 'apply-bundle-swap: %s\n' "$*" >&2; exit 1; }

[ "$#" -eq 3 ] || [ "$#" -eq 4 ] || die "usage: apply-bundle-swap.sh <tarball> <install-dir> <version> [<keep-previous-dir>]"
TARBALL="$1"
INSTALL_DIR="$2"
EXPECTED_VERSION="$3"
KEEP_DIR="${4:-}"
[ -n "${EXPECTED_VERSION}" ] || die "the expected version is empty"

[ -f "${TARBALL}" ] || die "tarball not found: ${TARBALL}"
case "${INSTALL_DIR}" in
  /*) ;;
  *) die "install dir must be an absolute path: ${INSTALL_DIR}" ;;
esac
if [ ! -d "${INSTALL_DIR}" ] || [ -L "${INSTALL_DIR}" ]; then
  die "install dir is not a real directory: ${INSTALL_DIR}"
fi
# Sanity gate: only ever swap a directory that actually looks like an Omega bundle,
# so a mis-computed path can never nuke an unrelated directory.
[ -f "${INSTALL_DIR}/omega-launch.cjs" ] || die "refusing to swap: ${INSTALL_DIR} does not contain omega-launch.cjs"
# Ownership gate: a registry install (npm owns its files) or an unpacked bundle
# has no install.sh receipt, so it is never replaced in place.
case "${INSTALL_DIR}" in
  */node_modules/@omega/cli) ;;
  *) die "refusing to swap: ${INSTALL_DIR} is not where install.sh puts omega in its install directory" ;;
esac
INSTALL_ROOT="$(cd -P "${INSTALL_DIR}/../../.." && pwd)" || die "could not resolve the install root of ${INSTALL_DIR}"
OWNER_RECEIPT="${INSTALL_ROOT}/.omega-install-owner"
if [ ! -f "${OWNER_RECEIPT}" ] || [ -L "${OWNER_RECEIPT}" ]; then
  die "refusing to swap: there is no install.sh receipt at ${OWNER_RECEIPT}"
fi
if [ "$(sed -n '1p' "${OWNER_RECEIPT}")" != "omega-cli-install-owner-v1" ] ||
  [ "$(sed -n '3p' "${OWNER_RECEIPT}")" != "install=${INSTALL_ROOT}" ]; then
  die "refusing to swap: ${OWNER_RECEIPT} is not install.sh's receipt for ${INSTALL_ROOT}"
fi
ALLOW_GITHUB_PACKAGE="0"
RELEASE_SOURCE="${INSTALL_ROOT}/.omega-release-source"
if [ -f "${RELEASE_SOURCE}" ] && [ ! -L "${RELEASE_SOURCE}" ] &&
  [ "$(sed -n '1p' "${RELEASE_SOURCE}")" = "omega-release-source-v1" ] &&
  [ "$(sed -n '3p' "${RELEASE_SOURCE}")" = "channel=github" ]; then
  ALLOW_GITHUB_PACKAGE="1"
fi

command -v tar >/dev/null 2>&1 || die "tar is required"
command -v node >/dev/null 2>&1 || die "node is required to verify the new build"

PARENT="$(dirname "${INSTALL_DIR}")"
[ -w "${PARENT}" ] || die "parent directory is not writable: ${PARENT}"
# The kept copy lives beside the install, so every rename stays inside one directory (same filesystem).
if [ -n "${KEEP_DIR}" ]; then
  [ "$(dirname "${KEEP_DIR}")" = "${PARENT}" ] || die "keep-previous dir must sit beside the install dir: ${KEEP_DIR}"
  [ "${KEEP_DIR}" != "${INSTALL_DIR}" ] || die "keep-previous dir must differ from the install dir"
fi

STAGE="$(mktemp -d "${PARENT}/.omega-swap-stage.XXXXXX")" || die "could not create staging dir in ${PARENT}"
TOKEN="$(basename "${STAGE}" | sed 's/^\.omega-swap-stage\.//')"
OLD="${PARENT}/.omega-swap-old.${TOKEN}"

cleanup() {
  # Best-effort: remove staging remnants. If the second rename failed after the
  # first, restore the previous install from OLD so the user is never left broken.
  if [ -d "${STAGE}" ]; then rm -rf "${STAGE}" 2>/dev/null || true; fi
  if [ -d "${OLD}" ] && [ ! -e "${INSTALL_DIR}" ]; then
    mv "${OLD}" "${INSTALL_DIR}" 2>/dev/null || \
      printf 'apply-bundle-swap: could not restore previous install to %s\n' "${INSTALL_DIR}" >&2
  fi
  if [ -d "${OLD}" ]; then rm -rf "${OLD}" 2>/dev/null || true; fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

# 1. Extract the tarball. `npm pack` output nests everything under `package/`, so
#    --strip-components=1 drops that prefix and lands the files directly in STAGE.
tar -xzf "${TARBALL}" -C "${STAGE}" --strip-components=1 || die "could not extract ${TARBALL}"

# 2. Prove the staged artifact before it can affect the live install. This also
#    catches a tarball missing chunks or built against a newer Node than we run.
[ -f "${STAGE}/omega-launch.cjs" ] || die "extracted artifact has no omega-launch.cjs"
[ -f "${STAGE}/omega.mjs" ] || die "extracted artifact has no omega.mjs"
[ -f "${STAGE}/package.json" ] || die "extracted artifact has no package.json"
# shellcheck disable=SC2016 # the ${...} below are JavaScript template literals, not shell expansions
# The files the next run and the next update need are checked too: the bin npm would have made
# executable (a tarball whose bin lost its exec bit installs, then every `omega` fails with
# "Permission denied" and install.sh no longer recognises the install), the held-name guard both
# entries import, and this script, so the swapped install can update itself again.
# The exit status is the verdict. Node may print warnings of its own (it does behind a proxy), so output alone
# never refuses an artifact; the output is only read for the reasons once the check has failed.
KIND_OUTPUT="$(node -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const stage = path.dirname(process.argv[1]);
  const pkg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const problems = [];
  const allowGithubPkg = process.argv[3] === "1";
  const validName = pkg.name === "@omega/cli" || (allowGithubPkg && pkg.name === "@future-agi/omega");
  if (!validName) problems.push(`its manifest is named ${pkg.name}, not the bundle install.sh installs`);
  if (pkg.omegaRelease !== undefined && !(allowGithubPkg && pkg.name === "@future-agi/omega")) {
    problems.push("it is the package npm installs from a registry (it carries a release identity)");
  }
  if (pkg.version !== process.argv[2]) problems.push(`its manifest says version ${pkg.version}, not ${process.argv[2]}`);
  const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin && pkg.bin.omega;
  const executable = (relative) => {
    const file = path.resolve(stage, relative);
    if (path.relative(stage, file).startsWith("..")) return `${relative} is outside the artifact`;
    let stat;
    try { stat = fs.lstatSync(file); } catch { return `it has no ${relative}`; }
    if (!stat.isFile()) return `${relative} is not a regular file`;
    if ((stat.mode & 0o100) === 0) return `${relative} is not executable (mode ${(stat.mode & 0o777).toString(8)})`;
    return undefined;
  };
  if (bin !== "./omega-launch.cjs" && bin !== "omega-launch.cjs") problems.push(`its bin is ${JSON.stringify(bin)}, not ./omega-launch.cjs`);
  for (const file of ["omega-launch.cjs", "apply-bundle-swap.sh"]) {
    const problem = executable(file);
    if (problem) problems.push(problem);
  }
  if (!fs.existsSync(path.join(stage, "held-name-guard.cjs"))) problems.push("it has no held-name-guard.cjs");
  if (problems.length > 0) {
    console.log(`problem: ${problems.join("; ")}`);
    process.exitCode = 1;
  }
' "${STAGE}/package.json" "${EXPECTED_VERSION}" "${ALLOW_GITHUB_PACKAGE}" 2>&1)" || {
  KIND_PROBLEMS="$(printf '%s\n' "${KIND_OUTPUT}" | sed -n 's/^problem: //p')"
  [ -n "${KIND_PROBLEMS}" ] || die "could not read the extracted artifact's package.json: ${KIND_OUTPUT}"
  die "refusing to install $(basename "${TARBALL}"): ${KIND_PROBLEMS}"
}
STAGED_VERSION="$(node "${STAGE}/omega-launch.cjs" --version 2>/dev/null)" || die "staged build failed its --version smoke check"
[ "${STAGED_VERSION}" = "${EXPECTED_VERSION}" ] ||
  die "refusing to install $(basename "${TARBALL}"): it reports version ${STAGED_VERSION}, not ${EXPECTED_VERSION}"

# 3. Atomic commit: move the current install aside, then move the new one into the
#    SAME path. rename(2) within one filesystem is atomic; a reader either sees the
#    whole old tree or the whole new tree, never a half-swapped mix.
mv "${INSTALL_DIR}" "${OLD}" || die "could not move current install aside"
if ! mv "${STAGE}" "${INSTALL_DIR}"; then
  # Roll back: the trap's cleanup will restore OLD → INSTALL_DIR.
  die "could not move new install into place"
fi

# 4. Success: the new install is in place. Keep the replaced one for `omega update rollback` when
#    asked to (an older kept copy is replaced), else drop it. The running process keeps its open inodes.
trap - EXIT
if [ -d "${STAGE}" ]; then rm -rf "${STAGE}" 2>/dev/null || true; fi

KEEP_FAILURE=""
keep_previous() {
  DISCARD="${PARENT}/.omega-swap-discard.${TOKEN}"
  if [ -e "${KEEP_DIR}" ] || [ -L "${KEEP_DIR}" ]; then
    # Only ever replace an earlier kept Omega install, never an unrelated path.
    if ! { [ -d "${KEEP_DIR}" ] && [ ! -L "${KEEP_DIR}" ] && [ -f "${KEEP_DIR}/omega-launch.cjs" ]; }; then
      KEEP_FAILURE="something that is not an Omega install is there; it was left as it is"
      return 1
    fi
    mv "${KEEP_DIR}" "${DISCARD}" || { KEEP_FAILURE="the older kept copy there could not be moved"; return 1; }
  fi
  # KEEP_DIR is absent now, so this is a plain rename (it cannot nest OLD inside an existing directory).
  if [ -e "${KEEP_DIR}" ] || ! mv "${OLD}" "${KEEP_DIR}"; then
    if [ -d "${DISCARD}" ] && [ ! -e "${KEEP_DIR}" ]; then mv "${DISCARD}" "${KEEP_DIR}" 2>/dev/null || true; fi
    KEEP_FAILURE="the rename failed"
    return 1
  fi
  rm -rf "${DISCARD}" 2>/dev/null || true
}

if [ -n "${KEEP_DIR}" ] && keep_previous; then
  printf 'apply-bundle-swap: kept the previous install at %s\n' "${KEEP_DIR}"
else
  if [ -n "${KEEP_DIR}" ]; then
    printf 'apply-bundle-swap: could not keep the previous install at %s (%s); the previous install was removed\n' "${KEEP_DIR}" "${KEEP_FAILURE}" >&2
  fi
  rm -rf "${OLD}" 2>/dev/null || true
fi

printf 'apply-bundle-swap: installed %s into %s\n' "$(basename "${TARBALL}")" "${INSTALL_DIR}"
