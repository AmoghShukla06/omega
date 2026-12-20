#!/usr/bin/env bash
#
# omega — one-command install: prebuilt release tarball (SHA-256 verified) or
# local `--from-source` build → `omega` on your PATH.
#
#   ./install.sh --tarball <url-or-file> --sha256 <hex>
#   ./install.sh --from-source
#   ./install.sh uninstall [--purge]
#   omega setup      # connect a model
#   omega chat       # start chatting
#
# What it does: installs either a SHA-256-verified prebuilt release tarball or a
# locally built standalone CLI artifact under ~/.local/share/omega and links
# `omega` into ~/.local/bin. The installed command does not point back at the
# checkout. No sudo or global npm state is required. Override paths with
# OMEGA_BIN_DIR and OMEGA_INSTALL_DIR.
set -euo pipefail
cd "$(dirname "$0")"
ROOT="$(pwd)"

say() { printf '\033[36m%s\033[0m\n' "$*"; }
ok()  { printf '\033[32m✓ %s\033[0m\n' "$*"; }
warn() { printf '\033[33m! %s\033[0m\n' "$*"; }
# True when PATH entry $1 is an omega command installed by the npm package.
is_npm_omega() {
  target="$(readlink -f -- "$1" 2>/dev/null || true)"
  case "${target}" in
    */node_modules/@future-agi/omega/*) return 0 ;;
  esac
  return 1
}
NPM_SWITCH_HINT="To switch from the npm package to this source install: npm uninstall -g @future-agi/omega, then run ./install.sh again and open a new shell (or run: hash -r)."
die() { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

usage() {
  cat <<'USAGE'
Usage:
  ./install.sh [--tarball <url-or-path> --sha256 <hex>] [--from-source] [--python-client]
  ./install.sh uninstall [--purge]
  ./install.sh --help

Options:
  --tarball <url-or-path>  Install a prebuilt Omega CLI release tarball (or set OMEGA_RELEASE_TARBALL)
  --sha256 <hex>           Required 64-hex SHA-256 checksum for --tarball (or set OMEGA_RELEASE_SHA256)
  --from-source            Build and bundle the CLI from this workspace checkout
  --python-client          Check Python venv and pip before installing the Python bridge
  uninstall [--purge]      Atomically remove the installed CLI (and ~/.omega with --purge)
  -h, --help               Show this help text
USAGE
}

ACTION="install"
PURGE_USER_DATA=false
INSTALL_FROM_SOURCE=false
PYTHON_CLIENT=false
PREBUILT_TARBALL="${OMEGA_RELEASE_TARBALL:-}"
PREBUILT_SHA256="${OMEGA_RELEASE_SHA256:-}"

if [ "${1:-}" = "uninstall" ]; then
  ACTION="uninstall"
  shift
  if [ "${1:-}" = "--purge" ]; then
    PURGE_USER_DATA=true
    shift
  fi
  [ "$#" -eq 0 ] || die "Usage: ./install.sh [uninstall [--purge]]"
else
  while [ "$#" -gt 0 ]; do
    case "$1" in
      -h|--help)
        usage
        exit 0
        ;;
      --from-source)
        INSTALL_FROM_SOURCE=true
        PREBUILT_TARBALL=""
        PREBUILT_SHA256=""
        shift
        ;;
      --python-client)
        PYTHON_CLIENT=true
        shift
        ;;
      --tarball)
        [ "$#" -ge 2 ] || die "--tarball requires a path or URL"
        PREBUILT_TARBALL="$2"
        shift 2
        ;;
      --sha256)
        [ "$#" -ge 2 ] || die "--sha256 requires a 64-character hex digest"
        PREBUILT_SHA256="$2"
        shift 2
        ;;
      *)
        die "Usage: ./install.sh [--tarball <url-or-path> --sha256 <hex>] [--from-source] [--python-client] | uninstall [--purge]"
        ;;
    esac
  done
fi

if [ -n "${PREBUILT_TARBALL}" ] && [ "${INSTALL_FROM_SOURCE}" = false ]; then
  [ -n "${PREBUILT_SHA256}" ] || die "Refusing unverified tarball install: pass --sha256 <hex> (or set OMEGA_RELEASE_SHA256)"
  case "${PREBUILT_SHA256}" in
    *[!0-9a-fA-F]*|'') die "Invalid --sha256 value: expected 64 hex characters" ;;
  esac
  [ "${#PREBUILT_SHA256}" -eq 64 ] || die "Invalid --sha256 length: expected 64 hex characters"
fi

# 1. Prerequisites -------------------------------------------------------------
command -v node >/dev/null 2>&1 || die "Node.js is required to manage the Omega CLI artifact (https://nodejs.org)"
if [ "${ACTION}" = "install" ]; then
  if [ -f "${ROOT}/packages/cli/bin/check-node.mjs" ]; then
    node "${ROOT}/packages/cli/bin/check-node.mjs"
  fi
  if [ -z "${PREBUILT_TARBALL}" ] && [ -z "${OMEGA_INSTALL_TEST_BUNDLE_DIR:-}" ]; then
    corepack enable >/dev/null 2>&1 || true
    command -v pnpm >/dev/null 2>&1 || die "pnpm not found. Run: npm install -g pnpm@10.12.1 (or pass --tarball <url> --sha256 <hex>)"
  fi
  if [ "${PYTHON_CLIENT}" = true ]; then
    PYTHON_COMMAND="${OMEGA_PYTHON:-python3}"
    command -v "${PYTHON_COMMAND}" >/dev/null 2>&1 || die "Python client requires ${PYTHON_COMMAND} 3.10+ with venv and pip. Debian/Ubuntu: sudo apt install python3-venv python3-pip"
    "${PYTHON_COMMAND}" -c 'import sys, venv, ensurepip, pip; assert sys.version_info >= (3, 10)' >/dev/null 2>&1 \
      || die "Python client requires ${PYTHON_COMMAND} 3.10+ with venv and pip. Debian/Ubuntu: sudo apt install python3-venv python3-pip"
    ok "Python client prerequisites are available"
  fi
  if [ "$(uname -s 2>/dev/null || true)" = "Linux" ]; then
    if command -v unshare >/dev/null 2>&1 && unshare --user --map-current-user --net --pid --fork --kill-child true >/dev/null 2>&1; then
      ok "Linux user namespaces are available for the local sandbox"
    elif command -v docker >/dev/null 2>&1 && docker version >/dev/null 2>&1; then
      warn "Linux user namespaces are unavailable; Docker can provide network-isolated sandboxes"
    else
      warn "Linux user namespaces are unavailable; local sandbox commands will be refused. Fix: run omega doctor sandbox, or enable them with sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0"
    fi
  fi
fi

# 2. Resolve and lock the install target ---------------------------------------
TARGET_DIR_INPUT="${OMEGA_BIN_DIR:-${HOME}/.local/bin}"
INSTALL_DIR_INPUT="${OMEGA_INSTALL_DIR:-${HOME}/.local/share/omega}"
case "${TARGET_DIR_INPUT}" in
  /*) ;;
  *) die "OMEGA_BIN_DIR must be an absolute path" ;;
esac
case "${INSTALL_DIR_INPUT}" in
  /*) ;;
  *) die "OMEGA_INSTALL_DIR must be an absolute path" ;;
esac
case "${TARGET_DIR_INPUT}${INSTALL_DIR_INPUT}" in
  *$'\n'*|*$'\r'*) die "Install paths must not contain newlines" ;;
esac
while [ "${TARGET_DIR_INPUT}" != "/" ] && [ "${TARGET_DIR_INPUT%/}" != "${TARGET_DIR_INPUT}" ]; do
  TARGET_DIR_INPUT="${TARGET_DIR_INPUT%/}"
done
while [ "${INSTALL_DIR_INPUT}" != "/" ] && [ "${INSTALL_DIR_INPUT%/}" != "${INSTALL_DIR_INPUT}" ]; do
  INSTALL_DIR_INPUT="${INSTALL_DIR_INPUT%/}"
done
[ "${TARGET_DIR_INPUT}" != "/" ] || die "OMEGA_BIN_DIR must not be the filesystem root"
[ "${INSTALL_DIR_INPUT}" != "/" ] || die "OMEGA_INSTALL_DIR must not be the filesystem root"

canonical_prospective_path() {
  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    let current = path.resolve(process.argv[1]);
    const suffix = [];
    while (!fs.existsSync(current)) {
      const parent = path.dirname(current);
      if (parent === current) break;
      suffix.unshift(path.basename(current));
      current = parent;
    }
    process.stdout.write(path.join(fs.realpathSync(current), ...suffix));
  ' "$1"
}

INSTALL_PARENT_INPUT="$(dirname "${INSTALL_DIR_INPUT}")"
INSTALL_NAME="${INSTALL_DIR_INPUT##*/}"
[ -n "${INSTALL_NAME}" ] && [ "${INSTALL_NAME}" != "." ] && [ "${INSTALL_NAME}" != ".." ] \
  || die "OMEGA_INSTALL_DIR must name an install directory"
TARGET_DIR="$(canonical_prospective_path "${TARGET_DIR_INPUT}")"
INSTALL_PARENT="$(canonical_prospective_path "${INSTALL_PARENT_INPUT}")"
INSTALL_DIR="${INSTALL_PARENT%/}/${INSTALL_NAME}"
case "${TARGET_DIR}/" in
  "${INSTALL_DIR}/"*) die "OMEGA_BIN_DIR must not be inside OMEGA_INSTALL_DIR" ;;
esac
case "${INSTALL_DIR}/" in
  "${TARGET_DIR}/"*) die "OMEGA_INSTALL_DIR must not be inside OMEGA_BIN_DIR" ;;
esac

path_exists() { [ -e "$1" ] || [ -L "$1" ]; }
USER_DATA_DIR=""
if [ "${PURGE_USER_DATA}" = true ]; then
  USER_DATA_INPUT="${OMEGA_HOME:-${HOME}/.omega}"
  case "${USER_DATA_INPUT}" in
    /*) ;;
    *) die "OMEGA_HOME must be an absolute path for uninstall --purge" ;;
  esac
  case "${USER_DATA_INPUT}" in *$'\n'*|*$'\r'*) die "OMEGA_HOME must not contain newlines" ;; esac
  while [ "${USER_DATA_INPUT}" != "/" ] && [ "${USER_DATA_INPUT%/}" != "${USER_DATA_INPUT}" ]; do
    USER_DATA_INPUT="${USER_DATA_INPUT%/}"
  done
  [ "${USER_DATA_INPUT}" != "/" ] || die "Refusing to purge the filesystem root"
  USER_DATA_NAME="${USER_DATA_INPUT##*/}"
  USER_DATA_PARENT="$(canonical_prospective_path "$(dirname "${USER_DATA_INPUT}")")"
  USER_DATA_DIR="${USER_DATA_PARENT%/}/${USER_DATA_NAME}"
  HOME_DIR="$(canonical_prospective_path "${HOME}")"
  [ "${USER_DATA_DIR}" != "${HOME_DIR}" ] || die "Refusing to purge the home directory"
  case "${USER_DATA_DIR}/" in
    "${INSTALL_DIR}/"*|"${TARGET_DIR}/"*) die "OMEGA_HOME must not overlap installer-managed paths" ;;
  esac
  case "${INSTALL_DIR}/" in "${USER_DATA_DIR}/"*) die "OMEGA_HOME must not contain OMEGA_INSTALL_DIR" ;; esac
  case "${TARGET_DIR}/" in "${USER_DATA_DIR}/"*) die "OMEGA_HOME must not contain OMEGA_BIN_DIR" ;; esac
  if path_exists "${USER_DATA_DIR}"; then
    [ -d "${USER_DATA_DIR}" ] && [ ! -L "${USER_DATA_DIR}" ] || die "Refusing to purge unsafe OMEGA_HOME: ${USER_DATA_DIR}"
  fi
fi
mkdir -p "${TARGET_DIR}" "${INSTALL_PARENT}"
[ "$(cd -P "${TARGET_DIR}" && pwd)" = "${TARGET_DIR}" ] || die "OMEGA_BIN_DIR changed while its path was validated"
[ "$(cd -P "${INSTALL_PARENT}" && pwd)" = "${INSTALL_PARENT}" ] || die "OMEGA_INSTALL_DIR parent changed while its path was validated"

rename_exact() {
  # node:fs rename maps directly to rename(2): unlike `mv source directory`, it
  # never interprets an existing destination as a directory to nest beneath.
  node -e 'require("node:fs").renameSync(process.argv[1], process.argv[2])' "$1" "$2"
}

LOCK_TOKEN="$$.$(date +%s).${RANDOM:-0}"
LOCK_DIR="${INSTALL_PARENT}/.${INSTALL_NAME}.omega-install.lock"
LOCK_OWNER="${LOCK_DIR}/owner"
LOCK_CANDIDATE=""
STALE_LOCK=""
STAGE_DIR=""
PREVIOUS_DIR="${INSTALL_PARENT}/.omega-previous.${LOCK_TOKEN}"
FAILED_DIR="${INSTALL_PARENT}/.omega-failed.${LOCK_TOKEN}"
CONFLICT_DIR="${INSTALL_PARENT}/.omega-conflict.${LOCK_TOKEN}"
REMOVED_DIR="${INSTALL_PARENT}/.omega-uninstall.${LOCK_TOKEN}"
COMMAND_LINK="${TARGET_DIR}/omega"
PREVIOUS_LINK="${TARGET_DIR}/.omega-link-previous.${LOCK_TOKEN}"
REMOVED_LINK="${TARGET_DIR}/.omega-link-uninstall.${LOCK_TOKEN}"
LINK_STAGE=""
LINK_INTENT="${TARGET_DIR}/.omega-link-intent.${LOCK_TOKEN}"
LINK_OWNER="${TARGET_DIR}/.omega-install-link-owner"
PREVIOUS_LINK_OWNER="${TARGET_DIR}/.omega-link-owner-previous.${LOCK_TOKEN}"
REMOVED_LINK_OWNER="${TARGET_DIR}/.omega-link-owner-uninstall.${LOCK_TOKEN}"
LINK_OWNER_STAGE=""
INSTALL_MARKER_NAME=".omega-install-transaction"
INSTALL_OWNER_NAME=".omega-install-owner"
PURGED_USER_DATA=""
[ -z "${USER_DATA_DIR}" ] || PURGED_USER_DATA="$(dirname "${USER_DATA_DIR}")/.omega-user-data-purge.${LOCK_TOKEN}"
TRANSACTION_DONE=false

LOCK_READ_PID=""
LOCK_READ_TOKEN=""
LOCK_READ_INSTALL=""
read_lock_owner() {
  local owner_file="$1" version pid_line token_line install_line extra
  [ -f "${owner_file}" ] && [ ! -L "${owner_file}" ] || return 1
  {
    IFS= read -r version || return 1
    IFS= read -r pid_line || return 1
    IFS= read -r token_line || return 1
    IFS= read -r install_line || return 1
    if IFS= read -r extra; then return 1; fi
  } < "${owner_file}"
  [ "${version}" = "omega-install-lock-v1" ] || return 1
  case "${pid_line}" in pid=*) LOCK_READ_PID="${pid_line#pid=}" ;; *) return 1 ;; esac
  case "${token_line}" in token=*) LOCK_READ_TOKEN="${token_line#token=}" ;; *) return 1 ;; esac
  case "${install_line}" in install=*) LOCK_READ_INSTALL="${install_line#install=}" ;; *) return 1 ;; esac
  case "${LOCK_READ_PID}" in ''|*[!0-9]*) return 1 ;; esac
  [ "${LOCK_READ_PID}" -gt 1 ] 2>/dev/null || return 1
  [ -n "${LOCK_READ_TOKEN}" ] || return 1
}

lock_is_ours() {
  [ -d "${LOCK_DIR}" ] && [ ! -L "${LOCK_DIR}" ] &&
    read_lock_owner "${LOCK_OWNER}" &&
    [ "${LOCK_READ_PID}" = "$$" ] &&
    [ "${LOCK_READ_TOKEN}" = "${LOCK_TOKEN}" ] &&
    [ "${LOCK_READ_INSTALL}" = "${INSTALL_DIR}" ]
}

release_lock() {
  if lock_is_ours; then
    rm -f "${LOCK_OWNER}"
    rmdir "${LOCK_DIR}" 2>/dev/null || printf '\033[33m! Could not remove install lock %s\033[0m\n' "${LOCK_DIR}" >&2
  fi
  [ -z "${LOCK_CANDIDATE}" ] || rm -rf "${LOCK_CANDIDATE}"
  [ -z "${STALE_LOCK}" ] || rm -rf "${STALE_LOCK}"
}

target_is_ours() {
  [ -f "${INSTALL_DIR}/${INSTALL_MARKER_NAME}" ] &&
    [ ! -L "${INSTALL_DIR}/${INSTALL_MARKER_NAME}" ] &&
    [ "$(sed -n '1p' "${INSTALL_DIR}/${INSTALL_MARKER_NAME}")" = "${LOCK_TOKEN}" ]
}

ARTIFACT_READ_ID=""
ARTIFACT_READ_INSTALL=""
ARTIFACT_READ_COMMAND=""
ARTIFACT_READ_TARGET=""
read_artifact_owner() {
  local owner_file="$1" expected_version="$2" version id_line install_line command_line target_line extra
  [ -f "${owner_file}" ] && [ ! -L "${owner_file}" ] || return 1
  {
    IFS= read -r version || return 1
    IFS= read -r id_line || return 1
    IFS= read -r install_line || return 1
    IFS= read -r command_line || return 1
    IFS= read -r target_line || return 1
    if IFS= read -r extra; then return 1; fi
  } < "${owner_file}"
  [ "${version}" = "${expected_version}" ] || return 1
  case "${id_line}" in id=*) ARTIFACT_READ_ID="${id_line#id=}" ;; *) return 1 ;; esac
  case "${install_line}" in install=*) ARTIFACT_READ_INSTALL="${install_line#install=}" ;; *) return 1 ;; esac
  case "${command_line}" in command=*) ARTIFACT_READ_COMMAND="${command_line#command=}" ;; *) return 1 ;; esac
  case "${target_line}" in target=*) ARTIFACT_READ_TARGET="${target_line#target=}" ;; *) return 1 ;; esac
  [ -n "${ARTIFACT_READ_ID}" ] &&
    [ "${ARTIFACT_READ_INSTALL}" = "${INSTALL_DIR}" ] &&
    [ "${ARTIFACT_READ_COMMAND}" = "${COMMAND_LINK}" ] &&
    [ "${ARTIFACT_READ_TARGET}" = "${INSTALL_DIR}/node_modules/.bin/omega" ]
}

write_artifact_owner() {
  local owner_file="$1" version="$2" id="$3"
  printf '%s\nid=%s\ninstall=%s\ncommand=%s\ntarget=%s\n' \
    "${version}" "${id}" "${INSTALL_DIR}" "${COMMAND_LINK}" \
    "${INSTALL_DIR}/node_modules/.bin/omega" > "${owner_file}"
}

artifact_layout_matches() {
  [ -d "${INSTALL_DIR}" ] && [ ! -L "${INSTALL_DIR}" ] &&
    [ -x "${INSTALL_DIR}/node_modules/.bin/omega" ] || return 1
  local pkg_json=""
  if [ -f "${INSTALL_DIR}/node_modules/@future-agi/omega/package.json" ]; then
    pkg_json="${INSTALL_DIR}/node_modules/@future-agi/omega/package.json"
  elif [ -f "${INSTALL_DIR}/node_modules/@omega/cli/package.json" ]; then
    pkg_json="${INSTALL_DIR}/node_modules/@omega/cli/package.json"
  else
    return 1
  fi
  local allow_github="0"
  local release_source="${INSTALL_DIR}/.omega-release-source"
  if [ -f "${release_source}" ] && [ ! -L "${release_source}" ] &&
    [ "$(sed -n '1p' "${release_source}")" = "omega-release-source-v1" ] &&
    [ "$(sed -n '3p' "${release_source}")" = "channel=github" ]; then
    allow_github="1"
  fi
  # A packed @future-agi/omega tarball installs under its own name. Under @omega/cli, only a copy that
  # install-remote.sh --github recorded may carry the published @future-agi/omega name.
  node -e '
    const pkg = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    const publishedDir = process.argv[1].endsWith("/node_modules/@future-agi/omega/package.json");
    const allowGithub = process.argv[2] === "1";
    const valid = publishedDir
      ? pkg.name === "@future-agi/omega"
      : pkg.name === "@omega/cli" || pkg.name === "@future-agi/omega";
    if (!valid) process.exit(1);
  ' "${pkg_json}" "${allow_github}" >/dev/null 2>&1
}

CURRENT_INSTALL_ID=""
owned_installation_matches() {
  artifact_layout_matches || return 1
  read_artifact_owner "${INSTALL_DIR}/${INSTALL_OWNER_NAME}" "omega-cli-install-owner-v1" || return 1
  local install_id="${ARTIFACT_READ_ID}"
  read_artifact_owner "${LINK_OWNER}" "omega-cli-link-owner-v1" || return 1
  [ "${ARTIFACT_READ_ID}" = "${install_id}" ] || return 1
  [ -L "${COMMAND_LINK}" ] &&
    [ "$(readlink "${COMMAND_LINK}")" = "${INSTALL_DIR}/node_modules/.bin/omega" ] || return 1
  CURRENT_INSTALL_ID="${install_id}"
}

legacy_installation_matches() {
  artifact_layout_matches &&
    ! path_exists "${INSTALL_DIR}/${INSTALL_OWNER_NAME}" &&
    ! path_exists "${LINK_OWNER}" &&
    [ -L "${COMMAND_LINK}" ] &&
    [ "$(readlink "${COMMAND_LINK}")" = "${INSTALL_DIR}/node_modules/.bin/omega" ]
}

link_owner_is_ours() {
  read_artifact_owner "${LINK_OWNER}" "omega-cli-link-owner-v1" &&
    [ "${ARTIFACT_READ_ID}" = "${LOCK_TOKEN}" ]
}

rollback() {
  if [ "${TRANSACTION_DONE}" = true ]; then
    set +e
    if [ "${ACTION}" = "install" ]; then
      rm -f "${INSTALL_DIR}/${INSTALL_MARKER_NAME}" "${LINK_INTENT}" \
        "${PREVIOUS_LINK}" "${PREVIOUS_LINK_OWNER}" "${LINK_OWNER_STAGE}"
      rm -rf "${PREVIOUS_DIR}"
      [ -z "${STAGE_DIR}" ] || rm -rf "${STAGE_DIR}"
    else
      rm -f "${REMOVED_LINK}" "${REMOVED_LINK_OWNER}"
      rm -rf "${REMOVED_DIR}"
      [ -z "${PURGED_USER_DATA}" ] || rm -rf "${PURGED_USER_DATA}"
    fi
    return
  fi
  set +e

  if [ "${ACTION}" = "uninstall" ]; then
    if [ -n "${PURGED_USER_DATA}" ] && path_exists "${PURGED_USER_DATA}" && ! path_exists "${USER_DATA_DIR}"; then
      rename_exact "${PURGED_USER_DATA}" "${USER_DATA_DIR}" || printf 'Failed to restore Omega user data %s\n' "${USER_DATA_DIR}" >&2
    fi
    if path_exists "${REMOVED_DIR}" && ! path_exists "${INSTALL_DIR}"; then
      rename_exact "${REMOVED_DIR}" "${INSTALL_DIR}" || printf 'Failed to restore uninstalled artifact %s\n' "${INSTALL_DIR}" >&2
    fi
    if path_exists "${REMOVED_LINK_OWNER}" && ! path_exists "${LINK_OWNER}"; then
      rename_exact "${REMOVED_LINK_OWNER}" "${LINK_OWNER}" || printf 'Failed to restore command ownership receipt %s\n' "${LINK_OWNER}" >&2
    fi
    if path_exists "${REMOVED_LINK}" && ! path_exists "${COMMAND_LINK}"; then
      rename_exact "${REMOVED_LINK}" "${COMMAND_LINK}" || printf 'Failed to restore command link %s\n' "${COMMAND_LINK}" >&2
    fi
    return
  fi

  [ -z "${LINK_STAGE}" ] || rm -f "${LINK_STAGE}"
  [ -z "${LINK_OWNER_STAGE}" ] || rm -f "${LINK_OWNER_STAGE}"

  # PREVIOUS_DIR and the transaction marker are durable facts written by the
  # filesystem operations themselves. They remain correct even when a signal
  # arrives after rename(2) but before Bash executes another statement.
  if path_exists "${PREVIOUS_DIR}"; then
    if path_exists "${INSTALL_DIR}"; then
      if target_is_ours; then
        rename_exact "${INSTALL_DIR}" "${FAILED_DIR}" || printf 'Failed to quarantine interrupted install %s\n' "${INSTALL_DIR}" >&2
      else
        rename_exact "${INSTALL_DIR}" "${CONFLICT_DIR}" || printf 'Failed to quarantine recreated install target %s\n' "${INSTALL_DIR}" >&2
      fi
    fi
    if ! path_exists "${INSTALL_DIR}"; then
      rename_exact "${PREVIOUS_DIR}" "${INSTALL_DIR}" || printf 'Failed to restore previous install %s\n' "${INSTALL_DIR}" >&2
    fi
  elif target_is_ours; then
    rename_exact "${INSTALL_DIR}" "${FAILED_DIR}" || printf 'Failed to remove interrupted fresh install %s\n' "${INSTALL_DIR}" >&2
  fi

  if path_exists "${PREVIOUS_LINK}"; then
    rename_exact "${PREVIOUS_LINK}" "${COMMAND_LINK}" || printf 'Failed to restore previous command link %s\n' "${COMMAND_LINK}" >&2
  elif path_exists "${LINK_INTENT}" && [ "$(readlink "${COMMAND_LINK}" 2>/dev/null)" = "${INSTALL_DIR}/node_modules/.bin/omega" ]; then
    rm -f "${COMMAND_LINK}"
  fi
  if path_exists "${PREVIOUS_LINK_OWNER}"; then
    rename_exact "${PREVIOUS_LINK_OWNER}" "${LINK_OWNER}" || printf 'Failed to restore previous command ownership receipt %s\n' "${LINK_OWNER}" >&2
  elif path_exists "${LINK_INTENT}" && link_owner_is_ours; then
    rm -f "${LINK_OWNER}"
  fi
  rm -f "${LINK_INTENT}"
  rm -rf "${FAILED_DIR}"
  [ -z "${STAGE_DIR}" ] || rm -rf "${STAGE_DIR}"
}

cleanup() {
  rollback
  release_lock
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

test_seam() {
  # Environment-only release-test hooks; there is intentionally no CLI surface.
  local phase="$1" signal_name
  if [ "${OMEGA_INSTALL_TEST_FAIL_AT:-}" = "${phase}" ]; then
    die "injected install failure at ${phase}"
  fi
  if [ "${OMEGA_INSTALL_TEST_RECREATE_TARGET_AT:-}" = "${phase}" ]; then
    mkdir "${INSTALL_DIR}" || die "could not recreate install target at ${phase}"
    printf 'recreated during %s\n' "${phase}" > "${INSTALL_DIR}/recreated-by-test"
  fi
  if [ "${OMEGA_INSTALL_TEST_HOLD_AT:-}" = "${phase}" ]; then
    [ -n "${OMEGA_INSTALL_TEST_READY_FILE:-}" ] && : > "${OMEGA_INSTALL_TEST_READY_FILE}"
    [ -n "${OMEGA_INSTALL_TEST_RELEASE_FILE:-}" ] || die "hold seam requires OMEGA_INSTALL_TEST_RELEASE_FILE"
    while [ ! -e "${OMEGA_INSTALL_TEST_RELEASE_FILE}" ]; do sleep 0.05; done
  fi
  if [ "${OMEGA_INSTALL_TEST_SIGNAL_AT:-}" = "${phase}" ]; then
    signal_name="${OMEGA_INSTALL_TEST_SIGNAL_NAME:-TERM}"
    case "${signal_name}" in HUP|INT|TERM) ;; *) die "unsupported injected signal ${signal_name}" ;; esac
    kill -s "${signal_name}" "$$"
    die "injected signal ${signal_name} did not terminate at ${phase}"
  fi
}

acquire_lock() {
  LOCK_CANDIDATE="$(mktemp -d "${INSTALL_PARENT}/.omega-lock-candidate.XXXXXX")"
  umask 077
  printf 'omega-install-lock-v1\npid=%s\ntoken=%s\ninstall=%s\n' \
    "$$" "${LOCK_TOKEN}" "${INSTALL_DIR}" > "${LOCK_CANDIDATE}/owner"

  if ! path_exists "${LOCK_DIR}" && rename_exact "${LOCK_CANDIDATE}" "${LOCK_DIR}" 2>/dev/null; then
    LOCK_CANDIDATE=""
    return
  fi
  [ -d "${LOCK_DIR}" ] && [ ! -L "${LOCK_DIR}" ] || die "Install lock path is not a safe directory: ${LOCK_DIR}"
  read_lock_owner "${LOCK_OWNER}" || die "Install lock owner is missing or malformed: ${LOCK_OWNER}"
  [ "${LOCK_READ_INSTALL}" = "${INSTALL_DIR}" ] || die "Install lock ownership does not match target ${INSTALL_DIR}"
  if kill -0 "${LOCK_READ_PID}" 2>/dev/null; then
    die "Another installer (pid ${LOCK_READ_PID}) holds ${LOCK_DIR}"
  fi

  STALE_LOCK="${LOCK_DIR}.stale.${LOCK_TOKEN}"
  path_exists "${STALE_LOCK}" && die "Refusing stale-lock quarantine collision: ${STALE_LOCK}"
  rename_exact "${LOCK_DIR}" "${STALE_LOCK}" 2>/dev/null || die "Install lock changed while checking stale owner; retry"
  if path_exists "${LOCK_DIR}" || ! rename_exact "${LOCK_CANDIDATE}" "${LOCK_DIR}" 2>/dev/null; then
    die "Another installer acquired ${LOCK_DIR} while stale lock was reclaimed"
  fi
  LOCK_CANDIDATE=""
  rm -rf "${STALE_LOCK}"
  STALE_LOCK=""
}

acquire_lock
test_seam "lock-held"

ARTIFACT_STATE=""
classify_artifact() {
  if ! path_exists "${INSTALL_DIR}" && ! path_exists "${COMMAND_LINK}" && ! path_exists "${LINK_OWNER}"; then
    ARTIFACT_STATE="absent"
  elif owned_installation_matches; then
    ARTIFACT_STATE="owned"
  elif legacy_installation_matches; then
    ARTIFACT_STATE="legacy"
  else
    if is_npm_omega "${COMMAND_LINK}"; then
      die "Refusing to manage artifact: ${COMMAND_LINK} belongs to the npm package @future-agi/omega. ${NPM_SWITCH_HINT}"
    fi
    _link_target=""
    if [ -L "${COMMAND_LINK}" ]; then
      _link_target="$(readlink "${COMMAND_LINK}" 2>/dev/null || true)"
    fi
    case "${_link_target}" in
      *node_modules/@future-agi/omega*|*npm*)
        die "Refusing to overwrite npm-managed omega at ${COMMAND_LINK} (-> ${_link_target}). To switch from npm to a source install, run 'npm uninstall -g @future-agi/omega' first or install into a separate bin directory with OMEGA_BIN_DIR=\"\$HOME/.local/bin\" ./install.sh"
        ;;
      *)
        die "Refusing to manage artifact: install, command link, or ownership receipt does not exactly match this installer (if npm installed omega here, run 'npm uninstall -g @future-agi/omega' or set OMEGA_BIN_DIR)"
        ;;
    esac
  fi
}
classify_artifact

if [ "${ACTION}" = "uninstall" ]; then
  for internal_path in "${REMOVED_DIR}" "${REMOVED_LINK}" "${REMOVED_LINK_OWNER}"; do
    path_exists "${internal_path}" && die "Refusing uninstall transaction path collision: ${internal_path}"
  done
  if [ -n "${PURGED_USER_DATA}" ]; then
    path_exists "${PURGED_USER_DATA}" && die "Refusing user-data purge quarantine collision: ${PURGED_USER_DATA}"
  fi

  if [ "${ARTIFACT_STATE}" != "absent" ]; then
    test_seam "before-uninstall-link-move"
    rename_exact "${COMMAND_LINK}" "${REMOVED_LINK}" || die "Could not atomically remove command link ${COMMAND_LINK}"
    test_seam "inside-uninstall-link-move"
    test_seam "after-uninstall-link-move"
    if [ "${ARTIFACT_STATE}" = "owned" ]; then
      rename_exact "${LINK_OWNER}" "${REMOVED_LINK_OWNER}" || die "Could not remove command ownership receipt ${LINK_OWNER}"
    fi
    test_seam "before-uninstall-install-move"
    rename_exact "${INSTALL_DIR}" "${REMOVED_DIR}" || die "Could not atomically remove installed artifact ${INSTALL_DIR}"
    test_seam "inside-uninstall-install-move"
    test_seam "after-uninstall-install-move"
  fi

  if [ "${PURGE_USER_DATA}" = true ] && path_exists "${USER_DATA_DIR}"; then
    [ -d "${USER_DATA_DIR}" ] && [ ! -L "${USER_DATA_DIR}" ] || die "Refusing to purge unsafe OMEGA_HOME: ${USER_DATA_DIR}"
    test_seam "before-user-data-purge-move"
    rename_exact "${USER_DATA_DIR}" "${PURGED_USER_DATA}" || die "Could not atomically quarantine Omega user data ${USER_DATA_DIR}"
    test_seam "inside-user-data-purge-move"
    test_seam "after-user-data-purge-move"
  fi

  TRANSACTION_DONE=true
  rollback
  if [ "${ARTIFACT_STATE}" = "absent" ]; then
    ok "Omega CLI artifact is already uninstalled"
  else
    ok "Uninstalled Omega CLI artifact from ${INSTALL_DIR}"
  fi
  if [ "${PURGE_USER_DATA}" = true ]; then
    ok "Purged Omega user data: ${USER_DATA_DIR}"
  else
    say "Preserved Omega user data and workspace .omega directories"
  fi
  exit 0
fi

# 3. Resolve release tarball (SHA-256 verified) or build from source -----------
# OMEGA_INSTALL_TEST_BUNDLE_DIR is deliberately an env-only test seam. The
# release smoke uses it to exercise the installer transaction against a packed
# artifact without rebuilding the monorepo for every injected failure case.
sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print tolower($1)}'
  else
    node -e 'const c=require("node:crypto"),f=require("node:fs");process.stdout.write(c.createHash("sha256").update(f.readFileSync(process.argv[1])).digest("hex"))' "$1"
  fi
}

VERIFIED_TARBALL=""
if [ -n "${OMEGA_INSTALL_TEST_BUNDLE_DIR:-}" ]; then
  BUNDLE_DIR="${OMEGA_INSTALL_TEST_BUNDLE_DIR}"
  say "Using test bundle: ${BUNDLE_DIR}"
elif [ -n "${PREBUILT_TARBALL}" ] && [ "${INSTALL_FROM_SOURCE}" = false ]; then
  STAGE_DIR="$(mktemp -d "${INSTALL_PARENT}/.omega-install.XXXXXX")"
  VERIFIED_TARBALL="${STAGE_DIR}/omega-release.tgz"
  case "${PREBUILT_TARBALL}" in
    https://*|http://*)
      _url_rest="${PREBUILT_TARBALL#*://}"
      _url_auth="${_url_rest%%[/?#]*}"
      case "${_url_auth}" in ''|*@*|*%*|*:*:*) die "Refusing malformed tarball URL: ${PREBUILT_TARBALL}" ;; esac
      case "${_url_auth}" in *:*) _url_host="${_url_auth%:*}" ;; *) _url_host="${_url_auth}" ;; esac
      if [ "${PREBUILT_TARBALL#http://}" != "${PREBUILT_TARBALL}" ]; then
        case "${_url_host}" in
          127.0.0.1|localhost) ;;
          *) die "Refusing insecure http:// tarball URL outside localhost: ${PREBUILT_TARBALL}" ;;
        esac
      fi
      say "Downloading prebuilt Omega CLI tarball…"
      if command -v curl >/dev/null 2>&1; then
        case "${PREBUILT_TARBALL}" in
          https://*) curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL -o "${VERIFIED_TARBALL}" "${PREBUILT_TARBALL}" || die "Could not download ${PREBUILT_TARBALL}" ;;
          *)         curl --proto '=http,https' --proto-redir '=http,https' -fsSL -o "${VERIFIED_TARBALL}" "${PREBUILT_TARBALL}" || die "Could not download ${PREBUILT_TARBALL}" ;;
        esac
      elif command -v wget >/dev/null 2>&1; then
        case "${PREBUILT_TARBALL}" in
          https://*) wget --https-only -q -O "${VERIFIED_TARBALL}" "${PREBUILT_TARBALL}" || die "Could not download ${PREBUILT_TARBALL}" ;;
          *)         wget -q -O "${VERIFIED_TARBALL}" "${PREBUILT_TARBALL}" || die "Could not download ${PREBUILT_TARBALL}" ;;
        esac
      else
        die "Need curl or wget to download ${PREBUILT_TARBALL} (or pass --from-source)"
      fi
      ;;
    *)
      [ -f "${PREBUILT_TARBALL}" ] || die "Prebuilt tarball not found: ${PREBUILT_TARBALL}"
      cp "${PREBUILT_TARBALL}" "${VERIFIED_TARBALL}"
      ;;
  esac
  ACTUAL_SHA256="$(sha256_file "${VERIFIED_TARBALL}")"
  EXPECTED_SHA256="$(printf '%s' "${PREBUILT_SHA256}" | tr 'A-F' 'a-f')"
  [ "${ACTUAL_SHA256}" = "${EXPECTED_SHA256}" ] \
    || die "SHA-256 verification failed for ${PREBUILT_TARBALL} (expected ${EXPECTED_SHA256}, got ${ACTUAL_SHA256})"
  ok "Verified release tarball SHA-256 (${EXPECTED_SHA256})"
else
  say "Installing dependencies (pnpm install --frozen-lockfile)…"
  pnpm install --frozen-lockfile
  say "Building the CLI and its dependencies (pnpm --filter @omega/cli... build)…"
  pnpm --filter "@omega/cli..." build
  say "Bundling the standalone CLI artifact…"
  pnpm --filter "@omega/cli" bundle
  BUNDLE_DIR="${ROOT}/packages/cli/dist-bundle"
fi

if [ -z "${VERIFIED_TARBALL}" ]; then
  [ -f "${BUNDLE_DIR}/package.json" ] || die "Bundle did not produce ${BUNDLE_DIR}/package.json"
  [ -f "${BUNDLE_DIR}/omega.mjs" ] || die "Bundle did not produce ${BUNDLE_DIR}/omega.mjs"
  if [ -z "${OMEGA_INSTALL_TEST_BUNDLE_DIR:-}" ]; then
    [ -f "${BUNDLE_DIR}/python-bridge/runtimes.js" ] || die "Bundle did not produce ${BUNDLE_DIR}/python-bridge/runtimes.js"
    [ -f "${BUNDLE_DIR}/python-bridge/omega_bridge/bootstrap.py" ] || die "Bundle did not produce ${BUNDLE_DIR}/python-bridge/omega_bridge/bootstrap.py"
    [ -f "${BUNDLE_DIR}/python-bridge/omega_bridge/adapters/langgraph.py" ] || die "Bundle did not produce ${BUNDLE_DIR}/python-bridge/omega_bridge/adapters/langgraph.py"
  fi
fi

# 4. Install the packed artifact and put `omega` on PATH ----------------------
for internal_path in "${PREVIOUS_DIR}" "${FAILED_DIR}" "${CONFLICT_DIR}" "${PREVIOUS_LINK}" \
  "${PREVIOUS_LINK_OWNER}" "${LINK_INTENT}"; do
  path_exists "${internal_path}" && die "Refusing installer transaction path collision: ${internal_path}"
done
[ -n "${STAGE_DIR}" ] || STAGE_DIR="$(mktemp -d "${INSTALL_PARENT}/.omega-install.XXXXXX")"
LINK_STAGE="$(mktemp "${TARGET_DIR}/.omega-link.XXXXXX")"
rm -f "${LINK_STAGE}"

if [ -n "${VERIFIED_TARBALL}" ]; then
  TARBALL="${VERIFIED_TARBALL}"
else
  TARBALL_NAME="$(cd "${BUNDLE_DIR}" && npm pack --silent --pack-destination "${STAGE_DIR}")"
  [ -n "${TARBALL_NAME}" ] || die "npm pack did not produce a tarball"
  TARBALL="${STAGE_DIR}/${TARBALL_NAME}"
  [ -f "${TARBALL}" ] || die "npm pack did not produce ${TARBALL}"
fi
# Install under @omega/cli whatever the tarball's name: a GitHub release asset is published as
# @future-agi/omega, and install.sh, install-remote.sh and `omega update --yes` expect this layout.
npm install --offline --prefix "${STAGE_DIR}/install" --ignore-scripts --no-audit --no-fund "@omega/cli@file:${TARBALL}"

BIN="${STAGE_DIR}/install/node_modules/.bin/omega"
[ -x "${BIN}" ] || die "Packed install did not produce an omega executable"
INSTALLED_PACKAGE=""
INSTALLED_PACKAGE_REL=""
if [ -e "${STAGE_DIR}/install/node_modules/@future-agi/omega" ] || [ -L "${STAGE_DIR}/install/node_modules/@future-agi/omega" ]; then
  INSTALLED_PACKAGE="${STAGE_DIR}/install/node_modules/@future-agi/omega"
  INSTALLED_PACKAGE_REL="../@future-agi/omega"
elif [ -e "${STAGE_DIR}/install/node_modules/@omega/cli" ] || [ -L "${STAGE_DIR}/install/node_modules/@omega/cli" ]; then
  INSTALLED_PACKAGE="${STAGE_DIR}/install/node_modules/@omega/cli"
  INSTALLED_PACKAGE_REL="../@omega/cli"
else
  die "Packed install did not contain @future-agi/omega or @omega/cli under ${STAGE_DIR}/install/node_modules"
fi
[ -d "${INSTALLED_PACKAGE}" ] && [ ! -L "${INSTALLED_PACKAGE}" ] || die "Packed install unexpectedly links to the checkout"
node -e '
  const pkg = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  if (pkg.name !== "@omega/cli" && pkg.name !== "@future-agi/omega") process.exit(1);
' "${INSTALLED_PACKAGE}/package.json" >/dev/null 2>&1   || die "Tarball is not the Omega CLI: its package.json is not named @omega/cli or @future-agi/omega"
if [ -z "${OMEGA_INSTALL_TEST_BUNDLE_DIR:-}" ] && [ -z "${VERIFIED_TARBALL}" ]; then
  [ -f "${INSTALLED_PACKAGE}/python-bridge/runtimes.js" ] || die "Packed install did not include python-bridge/runtimes.js"
  [ -f "${INSTALLED_PACKAGE}/python-bridge/omega_bridge/bootstrap.py" ] || die "Packed install did not include python-bridge/omega_bridge/bootstrap.py"
  [ -f "${INSTALLED_PACKAGE}/python-bridge/omega_bridge/adapters/langgraph.py" ] || die "Packed install did not include python-bridge/omega_bridge/adapters/langgraph.py"
fi
# Replace npm's symlink with a POSIX `exec node --` launcher so Node stops parsing
# `--env-file` before script arguments on Linux/Alpine/macOS while keeping `omega-launch.cjs`
# Windows-launchable (`#!/usr/bin/env node`).
if [ -f "${INSTALLED_PACKAGE}/omega-launch.cjs" ]; then
  rm -f "${BIN}"
  cat > "${BIN}" <<EOF
#!/bin/sh
set -eu
_omega_self="\$0"
while [ -L "\$_omega_self" ]; do
  _omega_link="\$(readlink "\$_omega_self")"
  case "\$_omega_link" in
    /*) _omega_self="\$_omega_link" ;;
    *) _omega_self="\$(dirname "\$_omega_self")/\$_omega_link" ;;
  esac
done
_omega_dir="\$(CDPATH= cd -- "\$(dirname "\$_omega_self")" && pwd -P)"
exec node -- "\${_omega_dir}/${INSTALLED_PACKAGE_REL}/omega-launch.cjs" "\$@"
EOF
  chmod 0755 "${BIN}"
fi
# Prove the staged executable before it can affect a working install or PATH
# command. This also catches packed chunks missing from the artifact.
"${BIN}" --version >/dev/null
write_artifact_owner "${STAGE_DIR}/install/${INSTALL_OWNER_NAME}" "omega-cli-install-owner-v1" "${LOCK_TOKEN}"
printf '%s\n' "${LOCK_TOKEN}" > "${STAGE_DIR}/install/${INSTALL_MARKER_NAME}"

if [ -e "${INSTALL_DIR}" ] || [ -L "${INSTALL_DIR}" ]; then
  test_seam "before-old-install-move"
  rename_exact "${INSTALL_DIR}" "${PREVIOUS_DIR}"
  test_seam "inside-old-install-move"
  test_seam "after-old-install-move"
fi
test_seam "install-commit"
test_seam "before-new-install-move"
path_exists "${INSTALL_DIR}" && die "Install target was recreated during commit: ${INSTALL_DIR}"
rename_exact "${STAGE_DIR}/install" "${INSTALL_DIR}" || die "Could not atomically commit staged install to ${INSTALL_DIR}"
test_seam "inside-new-install-move"
test_seam "after-new-install-move"
test_seam "after-install-commit"

# Copy, rather than move, the old command so it stays usable until the new link
# is ready. Exact rename atomically replaces files/symlinks and never nests.
if [ -e "${COMMAND_LINK}" ] || [ -L "${COMMAND_LINK}" ]; then
  cp -P "${COMMAND_LINK}" "${PREVIOUS_LINK}"
fi
if path_exists "${LINK_OWNER}"; then
  cp -P "${LINK_OWNER}" "${PREVIOUS_LINK_OWNER}"
fi
ln -s "${INSTALL_DIR}/node_modules/.bin/omega" "${LINK_STAGE}"
LINK_OWNER_STAGE="$(mktemp "${TARGET_DIR}/.omega-link-owner.XXXXXX")"
write_artifact_owner "${LINK_OWNER_STAGE}" "omega-cli-link-owner-v1" "${LOCK_TOKEN}"
printf '%s\n' "${LOCK_TOKEN}" > "${LINK_INTENT}"
test_seam "command-link-update"
test_seam "before-command-link-move"
rename_exact "${LINK_STAGE}" "${COMMAND_LINK}" || die "Could not atomically update command link ${COMMAND_LINK}"
test_seam "inside-command-link-move"
test_seam "after-command-link-move"
rename_exact "${LINK_OWNER_STAGE}" "${LINK_OWNER}" || die "Could not atomically update command ownership receipt ${LINK_OWNER}"
test_seam "after-command-link-update"

TRANSACTION_DONE=true
rm -f "${INSTALL_DIR}/${INSTALL_MARKER_NAME}" "${LINK_INTENT}"
rm -rf "${PREVIOUS_DIR}" "${PREVIOUS_LINK}" "${PREVIOUS_LINK_OWNER}" "${STAGE_DIR}"
ok "Installed: ${TARGET_DIR}/omega -> ${INSTALL_DIR}/node_modules/.bin/omega"

case ":${PATH}:" in
  *":${TARGET_DIR}:"*) ;;
  *) printf '\033[33m! %s is not on your PATH. Add it:\033[0m\n    export PATH="%s:$PATH"\n' "${TARGET_DIR}" "${TARGET_DIR}" ;;
esac
_resolved_omega="$(command -v omega 2>/dev/null || true)"
if [ -n "${_resolved_omega}" ] && [ "${_resolved_omega}" != "${TARGET_DIR}/omega" ]; then
  printf '\033[33m! Warning: another omega earlier on PATH (%s) shadows the newly installed %s/omega.\033[0m\n' "${_resolved_omega}" "${TARGET_DIR}"
  printf '  Put %s first on PATH (or run %s if the shadowing binary came from npm).\n' "${TARGET_DIR}" "'npm uninstall -g @future-agi/omega'"
fi

# Report which omega the next command runs: an earlier PATH entry (often an npm
# install) silently shadows the one just installed.
hash -r 2>/dev/null || true
RESOLVED_OMEGA="$(command -v omega 2>/dev/null || true)"
if [ -n "${RESOLVED_OMEGA}" ] && [ "${RESOLVED_OMEGA}" != "${COMMAND_LINK}" ]; then
  warn "Another omega comes earlier on your PATH, so 'omega' will still run ${RESOLVED_OMEGA}, not this install."
  if is_npm_omega "${RESOLVED_OMEGA}"; then
    echo "    ${NPM_SWITCH_HINT}"
  else
    echo "    Remove it, or put ${TARGET_DIR} before $(dirname -- "${RESOLVED_OMEGA}") on PATH."
  fi
  echo "    Until then, run this install as: ${COMMAND_LINK}"
fi

echo
ok "Done. Next:"
echo "    omega setup      # connect a model (guided)"
echo "    omega chat       # start the terminal chat experience"
echo "    # Note: local ./install.sh bundles record no default release server; update via 'git pull && ./install.sh' or set OMEGA_RELEASE_BASE_URL."
