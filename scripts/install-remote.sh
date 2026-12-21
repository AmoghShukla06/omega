#!/bin/sh
# shellcheck shell=sh
#
# omega — remote installer: `curl -fsSL <base>/install.sh | sh`
#
# Downloads a prebuilt, sha256-pinned Omega CLI bundle from the owner's SELF-HOSTED
# release server or GitHub Releases (`--github`) and installs `omega` onto your PATH.
# No clone, no Node/pnpm build, no registry: the bundle is self-contained JavaScript.
# You DO need Node.js 22+ on your PATH to RUN omega afterwards (the installer warns if
# it is missing). On Linux, the official Node builds also need glibc 2.28+; the installer
# detects musl and older glibc before downloading. The install has install.sh's layout and receipts and records the source
# it came from, so `omega update --yes` (and background auto-updates) updates it in place.
#
# Usage (env or flags; flags win):
#   curl -fsSL <release server>/install.sh | sh
#   curl -fsSL <release server>/install.sh | sh -s -- --version 1.0.0
#   curl -fsSL https://raw.githubusercontent.com/future-agi/omega/main/scripts/install-remote.sh | sh -s -- --github
#   OMEGA_RELEASE_BASE_URL=https://my.host sh install-remote.sh
#   OMEGA_INSTALL_SOURCE=github sh install-remote.sh
#
# <release server> is release/distribution.json `releaseServer.baseUrl`: an https host on a zone
# Future AGI holds. scripts/release/build-release.mjs writes it into the copy of this script it
# puts in the release (release-server/install.sh). This in-tree copy has no default and refuses to
# run until one of --base-url, OMEGA_RELEASE_BASE_URL, --github, or OMEGA_INSTALL_SOURCE=github is given.
#
# Flags:
#   --github              download SHA-256-verified tarball + SHA256SUMS.txt from GitHub Releases
#   --source <kind>       install source: server (default) or github (or $OMEGA_INSTALL_SOURCE)
#   --github-repo <o/r>   GitHub repository for --github (default: future-agi/omega; or $OMEGA_GITHUB_REPO)
#   --version <x.y.z>     install a specific pinned version instead of channel/release head
#   --channel <name>      release channel (default: stable)
#   --base-url <url>      release base URL (default: the one the release build stamped, if any)
#   --bin-dir <dir>       where to link `omega` (default: ~/.local/bin; or $OMEGA_BIN_DIR)
#   --install-dir <dir>   where to place the bundle (default: ~/.local/share/omega; or $OMEGA_INSTALL_DIR)
#   --uninstall           remove an existing omega install and its command link (add --purge to remove ~/.omega)
#   --purge               with --uninstall, also remove ~/.omega (or $OMEGA_HOME)
#   -h | --help           show this help
set -eu

# No default in the source tree: an installer must never fall back to a host nobody verified we
# hold (the former default, releases.futureagi.dev, is on a zone with no NS record). The release
# build replaces the next line, and only it, with releaseServer.baseUrl from release/distribution.json.
DEFAULT_BASE_URL="" # omega-release-stamp: releaseServer.baseUrl
DEFAULT_CHANNEL="stable"
DEFAULT_GITHUB_REPO="future-agi/omega"
DEFAULT_GITHUB_BASE_URL="https://github.com"
MIN_NODE_MAJOR="22"
MIN_NODE_MINOR="18"
MIN_GLIBC_MAJOR="2"
MIN_GLIBC_MINOR="28"

say()  { printf '\033[36m%s\033[0m\n' "$*"; }
ok()   { printf '\033[32m✓ %s\033[0m\n' "$*"; }
warn() { printf '\033[33m! %s\033[0m\n' "$*" >&2; }
die()  { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

# The bundle is plain JavaScript run by the user's own Node, so libc only matters when Node itself
# is missing or too old: then this explains why an official Node build may not run here.
linux_libc_hint() {
  [ "${OS}" = "Linux" ] || return 0

  _ldd="$(command -v ldd 2>/dev/null || true)"
  _libc_line=""
  if [ -n "${_ldd}" ]; then
    _libc_line="$("${_ldd}" --version 2>&1 | sed -n '1p' || true)"
  fi
  _musl=""
  case "${_libc_line}" in
    *musl*|*Musl*) _musl=1 ;;
  esac
  [ -f /etc/alpine-release ] && _musl=1
  if [ -n "${_musl}" ]; then
    printf ' This Linux host uses musl; official Node.js %s.%s+ builds require glibc %s.%s+. Install Node from your distribution (apk add nodejs), use a compatible container image such as ghcr.io/future-agi/omega-server, or an unofficial Node.js musl build from https://github.com/nodejs/unofficial-builds (see supported environments).' \
      "${MIN_NODE_MAJOR}" "${MIN_NODE_MINOR}" "${MIN_GLIBC_MAJOR}" "${MIN_GLIBC_MINOR}"
    return 0
  fi

  _glibc_version="$(printf '%s\n' "${_libc_line}" | sed -n 's/.*\([0-9][0-9]*\)\.\([0-9][0-9]*\).*/\1 \2/p')"
  if [ -z "${_glibc_version}" ]; then
    _getconf="$(command -v getconf 2>/dev/null || true)"
    if [ -n "${_getconf}" ]; then
      _glibc_version="$(${_getconf} GNU_LIBC_VERSION 2>/dev/null | sed -n 's/.*\([0-9][0-9]*\)\.\([0-9][0-9]*\).*/\1 \2/p')"
    fi
  fi
  _glibc_version="${_glibc_version:-unknown unknown}"
  _glibc_major="${_glibc_version%% *}"
  _glibc_minor="${_glibc_version#* }"
  case "${_glibc_major}:${_glibc_minor}" in
    *[!0-9:]*|:*) return 0 ;;
  esac
  if [ "${_glibc_major}" -lt "${MIN_GLIBC_MAJOR}" ] 2>/dev/null || \
    { [ "${_glibc_major}" -eq "${MIN_GLIBC_MAJOR}" ] 2>/dev/null && [ "${_glibc_minor}" -lt "${MIN_GLIBC_MINOR}" ] 2>/dev/null; }; then
    printf ' This Linux host has glibc %s.%s; official Node.js %s.%s+ builds require glibc %s.%s+. Use a compatible container image such as ghcr.io/future-agi/omega-server or an unofficial Node.js older-glibc build from https://github.com/nodejs/unofficial-builds (see supported environments).' \
      "${_glibc_major}" "${_glibc_minor}" "${MIN_NODE_MAJOR}" "${MIN_NODE_MINOR}" "${MIN_GLIBC_MAJOR}" "${MIN_GLIBC_MINOR}"
  fi
}

usage() {
  cat <<'EOF'
omega — remote installer: `curl -fsSL <base>/install.sh | sh`

Downloads a prebuilt, sha256-pinned Omega CLI bundle from the owner's SELF-HOSTED
release server or GitHub Releases (`--github`) and installs `omega` onto your PATH.
Requires Node.js 22.18+ on your PATH to run `omega` afterwards. On Linux, official
Node builds require glibc 2.28+; musl and older glibc hosts are pointed to a container
or a compatible unofficial Node build before any download starts.

Usage (env or flags; flags win):
  curl -fsSL <release server>/install.sh | sh
  curl -fsSL <release server>/install.sh | sh -s -- --version 1.0.0
  curl -fsSL https://raw.githubusercontent.com/future-agi/omega/main/scripts/install-remote.sh | sh -s -- --github
  OMEGA_RELEASE_BASE_URL=https://my.host sh install-remote.sh
  OMEGA_INSTALL_SOURCE=github sh install-remote.sh

Flags:
  --github              download SHA-256-verified tarball + SHA256SUMS.txt from GitHub Releases
  --source <kind>       install source: server (default) or github (or $OMEGA_INSTALL_SOURCE)
  --github-repo <o/r>   GitHub repository for --github (default: future-agi/omega; or $OMEGA_GITHUB_REPO)
  --version <x.y.z>     install a specific pinned version instead of channel/release head
  --channel <name>      release channel (default: stable)
  --base-url <url>      release base URL (default: the one the release build stamped, if any)
  --bin-dir <dir>       where to link `omega` (default: ~/.local/bin; or $OMEGA_BIN_DIR)
  --install-dir <dir>   where to place the bundle (default: ~/.local/share/omega; or $OMEGA_INSTALL_DIR)
  --uninstall           remove an existing omega install and its command link (add --purge to remove ~/.omega)
  --purge               with --uninstall, also remove ~/.omega (or $OMEGA_HOME)
  -h | --help           show this help

Uninstall (removes the command, its receipts and the install directory; ~/.omega is kept; set
OMEGA_BIN_DIR and OMEGA_INSTALL_DIR first if you installed with --bin-dir or --install-dir):
  curl -fsSL https://raw.githubusercontent.com/future-agi/omega/main/install.sh | bash -s -- uninstall
EOF
  exit 0
}

# url_ok <url>: true for https://<host>[:<port>][/<path>] on any DNS name or IPv4 address, and for
# plain http:// only when the host is exactly 127.0.0.1 or localhost (a test or a local mirror). The
# URL is parsed, never globbed: its characters must all be URL characters (no space, quote,
# backslash or control byte), the authority is what follows the scheme up to the first /, ? or #,
# and it may hold no userinfo and no percent-escape. So http://127.0.0.1:x@evil.example, whose host
# is evil.example, is refused, where a glob on "http://127.0.0.1:*" let it through to the remote host.
url_ok() {
  _url="$1"
  _stray="$(printf '%s' "${_url}" | LC_ALL=C tr -d 'A-Za-z0-9._~:/?#@!$&()*+,;=%-' | wc -c | tr -d ' ')"
  [ "${_stray}" = 0 ] || return 1
  case "${_url}" in
    https://*) _scheme=https; _rest="${_url#https://}" ;;
    http://*)  _scheme=http;  _rest="${_url#http://}" ;;
    *) return 1 ;;
  esac
  _authority="${_rest%%[/?#]*}"
  case "${_authority}" in ''|*@*|*%*|*:*:*) return 1 ;; esac
  case "${_authority}" in
    *:*) _host="${_authority%:*}"; _port="${_authority#*:}"
         case "${_port}" in ''|*[!0-9]*) return 1 ;; esac ;;
    *)   _host="${_authority}" ;;
  esac
  case "${_host}" in ''|*[!A-Za-z0-9.-]*|[.-]*|*[.-]) return 1 ;; esac
  if [ "${_scheme}" = http ]; then
    case "${_host}" in 127.0.0.1|localhost) ;; *) return 1 ;; esac
  fi
  return 0
}

repo_ok() {
  _repo="$1"
  case "${_repo}" in
    */*/*|/*|*/|'') return 1 ;;
    */*) ;;
    *) return 1 ;;
  esac
  _owner="${_repo%%/*}"
  _name="${_repo#*/}"
  case "${_owner}" in ''|.|..|.*|*.|*[!A-Za-z0-9._-]*) return 1 ;; esac
  case "${_name}" in ''|.|..|.*|*.|*[!A-Za-z0-9._-]*) return 1 ;; esac
  return 0
}

# ── 1. Parse flags + resolve config (flag > env > default) ────────────────────
BASE_URL="${OMEGA_RELEASE_BASE_URL:-${DEFAULT_BASE_URL}}"
CHANNEL="${OMEGA_RELEASE_CHANNEL:-${DEFAULT_CHANNEL}}"
INSTALL_SOURCE="${OMEGA_INSTALL_SOURCE:-}"
GITHUB_REPO="${OMEGA_GITHUB_REPO:-${DEFAULT_GITHUB_REPO}}"
GITHUB_BASE_URL="${OMEGA_GITHUB_BASE_URL:-${DEFAULT_GITHUB_BASE_URL}}"
BIN_DIR="${OMEGA_BIN_DIR:-${HOME}/.local/bin}"
INSTALL_DIR="${OMEGA_INSTALL_DIR:-${HOME}/.local/share/omega}"
PIN_VERSION=""
ACTION="install"
PURGE_USER_DATA="false"

while [ "$#" -gt 0 ]; do
  case "$1" in
    uninstall|--uninstall) ACTION="uninstall"; shift 1 ;;
    --purge)       PURGE_USER_DATA="true"; shift 1 ;;
    --github)      INSTALL_SOURCE="github"; shift 1 ;;
    --source)      [ "$#" -ge 2 ] && [ -n "$2" ] || die "$1 requires a value"; INSTALL_SOURCE="$2"; shift 2 ;;
    --github-repo) [ "$#" -ge 2 ] && [ -n "$2" ] || die "$1 requires a value"; GITHUB_REPO="$2"; shift 2 ;;
    --version)     [ "$#" -ge 2 ] && [ -n "$2" ] || die "$1 requires a value"; PIN_VERSION="$2"; shift 2 ;;
    --channel)     [ "$#" -ge 2 ] && [ -n "$2" ] || die "$1 requires a value"; CHANNEL="$2"; shift 2 ;;
    --base-url)    [ "$#" -ge 2 ] && [ -n "$2" ] || die "$1 requires a value"; BASE_URL="$2"; shift 2 ;;
    --bin-dir)     [ "$#" -ge 2 ] && [ -n "$2" ] || die "$1 requires a value"; BIN_DIR="$2"; shift 2 ;;
    --install-dir) [ "$#" -ge 2 ] && [ -n "$2" ] || die "$1 requires a value"; INSTALL_DIR="$2"; shift 2 ;;
    -h|--help)     usage ;;
    *)             die "unknown argument: $1 (try --help)" ;;
  esac
done

if [ "${ACTION}" = "uninstall" ]; then
  if [ -d "$(dirname "${INSTALL_DIR}")" ]; then
    PARENT="$(cd -P "$(dirname "${INSTALL_DIR}")" && pwd)" || die "could not resolve $(dirname "${INSTALL_DIR}")"
    INSTALL_DIR="${PARENT}/$(basename "${INSTALL_DIR}")"
  fi
  if [ -d "${BIN_DIR}" ]; then
    BIN_DIR="$(cd -P "${BIN_DIR}" && pwd)" || die "could not resolve ${BIN_DIR}"
  fi
  LINK="${BIN_DIR}/omega"
  TARGET="${INSTALL_DIR}/node_modules/.bin/omega"
  LINK_OWNER="${BIN_DIR}/.omega-install-link-owner"
  REMOVED_ANY="false"

  # --purge removes OMEGA_HOME: check it before anything is removed (the same rules as install.sh uninstall --purge).
  USER_DATA_DIR=""
  if [ "${PURGE_USER_DATA}" = "true" ]; then
    USER_DATA_DIR="${OMEGA_HOME:-${HOME}/.omega}"
    case "${USER_DATA_DIR}" in
      /*) ;;
      *) die "OMEGA_HOME must be an absolute path for --uninstall --purge (nothing was changed)" ;;
    esac
    while [ "${USER_DATA_DIR}" != "/" ] && [ "${USER_DATA_DIR%/}" != "${USER_DATA_DIR}" ]; do
      USER_DATA_DIR="${USER_DATA_DIR%/}"
    done
    [ "${USER_DATA_DIR}" != "/" ] || die "refusing to purge the filesystem root (nothing was changed)"
    USER_DATA_NAME="$(basename "${USER_DATA_DIR}")"
    case "${USER_DATA_NAME}" in
      .|..) die "refusing to purge ${USER_DATA_DIR}: OMEGA_HOME must not end in . or .. (nothing was changed)" ;;
    esac
    USER_DATA_PARENT="$(dirname "${USER_DATA_DIR}")"
    if [ -d "${USER_DATA_PARENT}" ]; then
      USER_DATA_PARENT="$(cd -P "${USER_DATA_PARENT}" && pwd)" || die "could not resolve ${USER_DATA_PARENT}"
    fi
    USER_DATA_DIR="${USER_DATA_PARENT%/}/${USER_DATA_NAME}"
    HOME_DIR="${HOME}"
    if [ -d "${HOME_DIR}" ]; then
      HOME_DIR="$(cd -P "${HOME_DIR}" && pwd)" || die "could not resolve ${HOME}"
    fi
    [ "${USER_DATA_DIR}" != "${HOME_DIR}" ] || die "refusing to purge the home directory ${HOME_DIR} (nothing was changed)"
    case "${HOME_DIR}/" in
      "${USER_DATA_DIR}/"*) die "refusing to purge ${USER_DATA_DIR}: it contains the home directory (nothing was changed)" ;;
    esac
    case "${USER_DATA_DIR}/" in
      "${INSTALL_DIR}/"*|"${BIN_DIR}/"*) die "OMEGA_HOME must not overlap installer-managed paths (nothing was changed)" ;;
    esac
    case "${INSTALL_DIR}/" in "${USER_DATA_DIR}/"*) die "OMEGA_HOME must not contain the install directory (nothing was changed)" ;; esac
    case "${BIN_DIR}/" in "${USER_DATA_DIR}/"*) die "OMEGA_HOME must not contain the bin directory (nothing was changed)" ;; esac
    if [ -e "${USER_DATA_DIR}" ] || [ -L "${USER_DATA_DIR}" ]; then
      [ -d "${USER_DATA_DIR}" ] && [ ! -L "${USER_DATA_DIR}" ] ||
        die "refusing to purge ${USER_DATA_DIR}: it is not a directory (a symlink or a file; nothing was changed)"
    fi
  fi

  if [ -e "${INSTALL_DIR}" ] || [ -L "${INSTALL_DIR}" ]; then
    RECEIPT="${INSTALL_DIR}/.omega-install-owner"
    if [ -L "${INSTALL_DIR}" ] || [ ! -d "${INSTALL_DIR}" ]; then
      die "refusing to uninstall ${INSTALL_DIR}: it is not a directory omega installed (nothing was changed)"
    elif [ -f "${RECEIPT}" ] && [ ! -L "${RECEIPT}" ] &&
      [ "$(sed -n '1p' "${RECEIPT}")" = "omega-cli-install-owner-v1" ] &&
      [ "$(sed -n '3p' "${RECEIPT}")" = "install=${INSTALL_DIR}" ]; then
      :
    elif [ -f "${INSTALL_DIR}/omega-launch.cjs" ] && [ -f "${INSTALL_DIR}/package.json" ] &&
      grep -Eq '"name": *"@(omega/cli|future-agi/omega)"' "${INSTALL_DIR}/package.json"; then
      :
    else
      die "refusing to uninstall ${INSTALL_DIR}: it is not an omega install (no install receipt; nothing was changed)"
    fi
  fi

  if [ -e "${LINK}" ] || [ -L "${LINK}" ]; then
    if [ ! -L "${LINK}" ]; then
      die "refusing to uninstall ${LINK}: it is not a link omega made (nothing was changed)"
    fi
    case "$(readlink "${LINK}")" in
      "${TARGET}"|"${INSTALL_DIR}/omega-launch.cjs") ;;
      *) die "refusing to uninstall ${LINK}: it points at $(readlink "${LINK}"), not at omega's install in ${INSTALL_DIR} (nothing was changed)" ;;
    esac
    rm -f "${LINK}" || die "could not remove ${LINK}"
    REMOVED_ANY="true"
  fi
  if [ -e "${LINK_OWNER}" ] || [ -L "${LINK_OWNER}" ]; then
    rm -f "${LINK_OWNER}" || die "could not remove ${LINK_OWNER}"
  fi
  if [ -d "${INSTALL_DIR}" ]; then
    rm -rf "${INSTALL_DIR}" || die "could not remove ${INSTALL_DIR}"
    REMOVED_ANY="true"
  fi
  if [ "${PURGE_USER_DATA}" = "true" ]; then
    if [ -d "${USER_DATA_DIR}" ] && [ ! -L "${USER_DATA_DIR}" ]; then
      rm -rf "${USER_DATA_DIR}" || die "could not purge ${USER_DATA_DIR}"
      ok "purged Omega user data: ${USER_DATA_DIR}"
    fi
  fi
  if [ "${REMOVED_ANY}" = "true" ]; then
    ok "uninstalled omega from ${INSTALL_DIR}"
  else
    ok "omega is already uninstalled"
  fi
  exit 0
fi

# Strip trailing slashes so URL/path joins never double up.
BASE_URL="$(printf '%s' "${BASE_URL}" | sed 's:/*$::')"
GITHUB_BASE_URL="$(printf '%s' "${GITHUB_BASE_URL}" | sed 's:/*$::')"

# Auto-detect GitHub Releases URL when passed via --base-url / OMEGA_RELEASE_BASE_URL without --source.
if [ -z "${INSTALL_SOURCE}" ] && [ -n "${BASE_URL}" ]; then
  url_ok "${BASE_URL}" || die "base URL must be https (plain http only on 127.0.0.1 or localhost; no user:password@): ${BASE_URL}"
  case "${BASE_URL}" in
    https://github.com/*/*)
      _gh_path="${BASE_URL#https://github.com/}"
      _gh_owner="${_gh_path%%/*}"
      _gh_rest="${_gh_path#*/}"
      _gh_repo="${_gh_rest%%/*}"
      _gh_tail="${_gh_rest#"${_gh_repo}"}"
      case "${_gh_tail}" in
        ""|/releases|/releases/*)
          INSTALL_SOURCE="github"
          GITHUB_BASE_URL="https://github.com"
          GITHUB_REPO="${_gh_owner}/${_gh_repo}"
          ;;
      esac
      ;;
  esac
fi

if [ -z "${INSTALL_SOURCE}" ]; then
  INSTALL_SOURCE="server"
fi

case "${INSTALL_SOURCE}" in
  server)
    [ -n "${BASE_URL}" ] || die "no release server is configured: this copy of the installer was not stamped by a release build. Pass --base-url https://<release server> or set OMEGA_RELEASE_BASE_URL (nothing was downloaded)."
    # https only; plain http only for a server on this machine (a test or a local mirror). See url_ok.
    url_ok "${BASE_URL}" || die "base URL must be https (plain http only on 127.0.0.1 or localhost; no user:password@): ${BASE_URL}"
    ;;
  github)
    url_ok "${GITHUB_BASE_URL}" || die "GitHub base URL must be https (plain http only on 127.0.0.1 or localhost; no user:password@): ${GITHUB_BASE_URL}"
    repo_ok "${GITHUB_REPO}" || die "invalid GitHub repository: ${GITHUB_REPO} (expected owner/repo)"
    ;;
  *)
    die "invalid install source: ${INSTALL_SOURCE} (expected server or github)"
    ;;
esac

case "${PIN_VERSION}" in
  *[!0-9A-Za-z.+-]*) die "invalid version: ${PIN_VERSION}" ;;
esac
case "${CHANNEL}" in
  *[!A-Za-z0-9._-]*|'') die "invalid channel: ${CHANNEL}" ;;
esac
case "${BIN_DIR}" in /*) ;; *) die "bin dir must be absolute: ${BIN_DIR}" ;; esac
case "${INSTALL_DIR}" in /*) ;; *) die "install dir must be absolute: ${INSTALL_DIR}" ;; esac
# Neither directory may hold the other (checked again on the resolved paths before anything is moved).
case "${BIN_DIR%/}/" in "${INSTALL_DIR%/}/"*) die "bin dir must not be inside the install dir (nothing was downloaded)" ;; esac
case "${INSTALL_DIR%/}/" in "${BIN_DIR%/}/"*) die "install dir must not be inside the bin dir (nothing was downloaded)" ;; esac

# ── 2. Tooling: a downloader + a sha256 hasher + tar ──────────────────────────
if command -v curl >/dev/null 2>&1; then
  DL_TO_FILE() {
    case "$1" in
      https://*) curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL -o "$2" "$1" ;;
      *)         curl --proto '=http,https' --proto-redir '=http,https' -fsSL -o "$2" "$1" ;;
    esac
  }
  DL_TO_STDOUT() {
    case "$1" in
      https://*) curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL "$1" ;;
      *)         curl --proto '=http,https' --proto-redir '=http,https' -fsSL "$1" ;;
    esac
  }
elif command -v wget >/dev/null 2>&1; then
  DL_TO_FILE() {
    case "$1" in
      https://*) wget --https-only -q -O "$2" "$1" ;;
      *)         wget -q -O "$2" "$1" ;;
    esac
  }
  DL_TO_STDOUT() {
    case "$1" in
      https://*) wget --https-only -q -O - "$1" ;;
      *)         wget -q -O - "$1" ;;
    esac
  }
else
  die "need curl or wget to download the release"
fi
command -v tar >/dev/null 2>&1 || die "need tar to unpack the release"

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}';
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | awk '{print $1}';
  else die "need sha256sum or shasum to verify the download"; fi
}

# Extract one string field from a small, trusted JSON manifest without jq/node.
json_string_field() {
  # $1 = json, $2 = field name → prints the value or nothing.
  printf '%s' "$1" | tr -d '\r\n' | sed -n 's/.*"'"$2"'"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p'
}

# Extract "<sha256>\t<asset>\t<version>" from a GitHub Release SHA256SUMS.txt file.
github_checksum_entry() {
  # $1 = SHA256SUMS.txt text, $2 = pinned version without leading 'v' (or empty for latest)
  printf '%s\n' "$1" | awk -v want="$2" '
    {
      sub(/\r$/, "")
      if ($0 ~ /^[[:space:]]*$/ || $0 ~ /^[[:space:]]*#/) next
      hash = $1
      file = $2
      sub(/^\*/, "", file)
      sub(/^\.\//, "", file)
      if (length(hash) != 64 || hash !~ /^[0-9a-fA-F]+$/) next
      if (want != "") {
        if (file == ("omega-cli-" want ".tar.gz") || file == ("omega-cli-" want ".tgz")) {
          print hash "\t" file "\t" want
          exit 0
        }
      } else {
        if (file ~ /^omega-cli-[0-9][0-9A-Za-z.+-]*\.(tar\.gz|tgz)$/) {
          ver = file
          sub(/^omega-cli-/, "", ver)
          sub(/\.(tar\.gz|tgz)$/, "", ver)
          print hash "\t" file "\t" ver
          exit 0
        }
      }
    }
  '
}

# ── 3. Detect OS/arch (informational — the bundle is arch-independent JS) ──────
OS="$(uname -s 2>/dev/null || echo unknown)"
ARCH="$(uname -m 2>/dev/null || echo unknown)"
say "omega installer — ${OS}/${ARCH}"

# ── 4. Fetch the manifest / SHA256SUMS.txt (channel head or pinned version) ───
if [ "${INSTALL_SOURCE}" = "github" ]; then
  GH_PIN="${PIN_VERSION#v}"
  if [ -n "${GH_PIN}" ]; then
    GH_DOWNLOAD_BASE="${GITHUB_BASE_URL}/${GITHUB_REPO}/releases/download/v${GH_PIN}"
  else
    GH_DOWNLOAD_BASE="${GITHUB_BASE_URL}/${GITHUB_REPO}/releases/latest/download"
  fi
  RECORDED_BASE_URL="${GITHUB_BASE_URL}/${GITHUB_REPO}/releases"
  RECORDED_CHANNEL="github"
  CHECKSUMS_URL="${GH_DOWNLOAD_BASE}/SHA256SUMS.txt"
  say "  release source: ${GITHUB_BASE_URL}/${GITHUB_REPO} (github releases)"
  say "  checksums: ${CHECKSUMS_URL}"
  CHECKSUMS="$(DL_TO_STDOUT "${CHECKSUMS_URL}")" || die "could not download checksums ${CHECKSUMS_URL}"
  GH_MATCH="$(github_checksum_entry "${CHECKSUMS}" "${GH_PIN}")"
  [ -n "${GH_MATCH}" ] || die "SHA256SUMS.txt at ${CHECKSUMS_URL} has no matching omega-cli release asset"
  SHA256="$(printf '%s\n' "${GH_MATCH}" | awk -F '\t' '{print $1}')"
  ASSET_NAME="$(printf '%s\n' "${GH_MATCH}" | awk -F '\t' '{print $2}')"
  VERSION="$(printf '%s\n' "${GH_MATCH}" | awk -F '\t' '{print $3}')"
  case "${ASSET_NAME}" in
    */*|*..*|'') die "invalid asset name in SHA256SUMS.txt: ${ASSET_NAME}" ;;
  esac
  case "${VERSION}" in
    *[!0-9A-Za-z.+-]*|'') die "invalid version in SHA256SUMS.txt: ${VERSION}" ;;
  esac
  URL="${GH_DOWNLOAD_BASE}/${ASSET_NAME}"
  url_ok "${URL}" || die "release asset URL is not https (plain http only on 127.0.0.1 or localhost; no user:password@): ${URL}"
else
  RECORDED_BASE_URL="${BASE_URL}"
  RECORDED_CHANNEL="${CHANNEL}"
  say "  release source: ${BASE_URL} (channel ${CHANNEL})"
  if [ -n "${PIN_VERSION}" ]; then
    MANIFEST_URL="${BASE_URL}/${CHANNEL}/versions/${PIN_VERSION}.json"
  else
    MANIFEST_URL="${BASE_URL}/${CHANNEL}/latest.json"
  fi
  say "  manifest: ${MANIFEST_URL}"
  MANIFEST="$(DL_TO_STDOUT "${MANIFEST_URL}")" || die "could not download manifest ${MANIFEST_URL}"

  VERSION="$(json_string_field "${MANIFEST}" version)"
  URL="$(json_string_field "${MANIFEST}" url)"
  SHA256="$(json_string_field "${MANIFEST}" sha256)"
  [ -n "${VERSION}" ] || die "manifest missing 'version'"
  case "${VERSION}" in
    *[!0-9A-Za-z.+-]*|.*|*..*|'') die "invalid version in manifest: ${VERSION}" ;;
  esac
  [ -n "${URL}" ] || die "manifest missing 'url'"
  [ -n "${SHA256}" ] || die "manifest missing 'sha256'"
  url_ok "${URL}" || die "manifest 'url' is not https (plain http only on 127.0.0.1 or localhost; no user:password@): ${URL}"
  case "${SHA256}" in
    *[!0-9a-fA-F]*|'') die "manifest 'sha256' is not hex" ;;
  esac
fi

# ── 5. Download the tarball and verify its sha256 BEFORE touching the install ──
# Note on checksum origin: SHA256SUMS.txt / latest.json is fetched over HTTPS from the release origin.
# For out-of-band cryptographic verification, pass OMEGA_RELEASE_PUBLIC_KEY=<path-to-ed25519-pub.pem>
# (verifies <manifest>.sig via openssl pkeyutl) or OMEGA_VERIFY_COSIGN=1 (verifies via cosign).
TMP="$(mktemp -d "${TMPDIR:-/tmp}/omega-install.XXXXXX")" || die "could not create temp dir"
trap 'rm -rf "${TMP}" "${SWAP_TMP:-}"' EXIT
trap 'exit 130' HUP INT TERM
if [ -n "${OMEGA_RELEASE_PUBLIC_KEY:-}" ]; then
  command -v openssl >/dev/null 2>&1 || die "OMEGA_RELEASE_PUBLIC_KEY is set but openssl is not installed"
  [ -f "${OMEGA_RELEASE_PUBLIC_KEY}" ] || die "OMEGA_RELEASE_PUBLIC_KEY file not found: ${OMEGA_RELEASE_PUBLIC_KEY}"
  if [ "${INSTALL_SOURCE}" = "github" ]; then
    SIG_TARGET_URL="${CHECKSUMS_URL}"
    printf '%s' "${CHECKSUMS}" > "${TMP}/manifest.raw"
  else
    SIG_TARGET_URL="${MANIFEST_URL}"
    printf '%s' "${MANIFEST}" > "${TMP}/manifest.raw"
  fi
  DL_TO_FILE "${SIG_TARGET_URL}.sig" "${TMP}/manifest.sig" || die "could not download signature ${SIG_TARGET_URL}.sig"
  openssl pkeyutl -verify -pubin -inkey "${OMEGA_RELEASE_PUBLIC_KEY}" -rawin -in "${TMP}/manifest.raw" -sigfile "${TMP}/manifest.sig" >/dev/null 2>&1 \
    || die "Ed25519 signature verification failed for ${SIG_TARGET_URL} — refusing to install"
  ok "verified Ed25519 signature for ${SIG_TARGET_URL}"
elif [ "${OMEGA_VERIFY_COSIGN:-0}" = "1" ]; then
  command -v cosign >/dev/null 2>&1 || die "OMEGA_VERIFY_COSIGN=1 is set but cosign is not installed"
  SIG_TARGET_URL="${MANIFEST_URL:-${CHECKSUMS_URL}}"
  if [ "${INSTALL_SOURCE}" = "github" ]; then printf '%s' "${CHECKSUMS}" > "${TMP}/manifest.raw"; else printf '%s' "${MANIFEST}" > "${TMP}/manifest.raw"; fi
  DL_TO_FILE "${SIG_TARGET_URL}.bundle" "${TMP}/manifest.bundle" || die "could not download cosign bundle ${SIG_TARGET_URL}.bundle"
  cosign verify-blob --bundle "${TMP}/manifest.bundle" \
    --certificate-oidc-issuer "${OMEGA_COSIGN_ISSUER:-https://token.actions.githubusercontent.com}" \
    --certificate-identity-regexp "${OMEGA_COSIGN_IDENTITY:-^https://github.com/future-agi/}" \
    "${TMP}/manifest.raw" >/dev/null 2>&1 || die "cosign signature verification failed for ${SIG_TARGET_URL}"
  ok "verified cosign bundle for ${SIG_TARGET_URL}"
fi
TARBALL="${TMP}/omega-cli-${VERSION}.tgz"
say "  downloading omega ${VERSION}…"
DL_TO_FILE "${URL}" "${TARBALL}" || die "could not download ${URL}"

GOT="$(sha256_of "${TARBALL}")"
WANT="$(printf '%s' "${SHA256}" | tr 'A-F' 'a-f')"
GOT="$(printf '%s' "${GOT}" | tr 'A-F' 'a-f')"
[ "${GOT}" = "${WANT}" ] || die "sha256 mismatch — refusing to install (want ${WANT}, got ${GOT})"
ok "verified sha256 ${WANT}"

# ── 6. Stage, prove, then atomically install ─────────────────────────────────
# The layout is install.sh's, so `omega update --yes` (packages/cli/src/update/install-owner.ts and
# apply-bundle-swap.sh) recognises this copy as one it may replace, and install.sh's uninstall removes it:
#   <install dir>/node_modules/@omega/cli/   the extracted bundle
#   <install dir>/node_modules/.bin/omega     POSIX `exec node --` launcher for ../@omega/cli/omega-launch.cjs
#   <install dir>/.omega-install-owner        the ownership receipt (five lines, install.sh's format)
#   <install dir>/.omega-release-source       the release source and channel this copy came from
#   <bin dir>/omega -> <install dir>/node_modules/.bin/omega, beside <bin dir>/.omega-install-link-owner
mkdir -p "$(dirname "${INSTALL_DIR}")" "${BIN_DIR}"
# Receipts name real paths: the update checks compare them with realpath (macOS /var is /private/var).
PARENT="$(cd -P "$(dirname "${INSTALL_DIR}")" && pwd)" || die "could not resolve $(dirname "${INSTALL_DIR}")"
INSTALL_DIR="${PARENT}/$(basename "${INSTALL_DIR}")"
BIN_DIR="$(cd -P "${BIN_DIR}" && pwd)" || die "could not resolve ${BIN_DIR}"
case "${BIN_DIR}/" in "${INSTALL_DIR}/"*) die "bin dir must not be inside the install dir" ;; esac
case "${INSTALL_DIR}/" in "${BIN_DIR}/"*) die "install dir must not be inside the bin dir" ;; esac
LINK="${BIN_DIR}/omega"
TARGET="${INSTALL_DIR}/node_modules/.bin/omega"
LINK_OWNER="${BIN_DIR}/.omega-install-link-owner"
INSTALL_ID="remote.$(date +%s).$$"

# Replace only what is omega's: an install with install.sh's receipt for this directory, or the layout
# earlier versions of this script wrote (the bundle extracted into the directory itself).
if [ -e "${INSTALL_DIR}" ] || [ -L "${INSTALL_DIR}" ]; then
  RECEIPT="${INSTALL_DIR}/.omega-install-owner"
  if [ -L "${INSTALL_DIR}" ] || [ ! -d "${INSTALL_DIR}" ]; then
    die "refusing to replace ${INSTALL_DIR}: it is not a directory omega installed (nothing was changed)"
  elif [ -f "${RECEIPT}" ] && [ ! -L "${RECEIPT}" ] &&
    [ "$(sed -n '1p' "${RECEIPT}")" = "omega-cli-install-owner-v1" ] &&
    [ "$(sed -n '3p' "${RECEIPT}")" = "install=${INSTALL_DIR}" ]; then
    :
  elif [ -f "${INSTALL_DIR}/omega-launch.cjs" ] && [ -f "${INSTALL_DIR}/package.json" ] &&
    grep -Eq '"name": *"@(omega/cli|future-agi/omega)"' "${INSTALL_DIR}/package.json"; then
    :
  else
    die "refusing to replace ${INSTALL_DIR}: it is not an omega install (no install receipt; nothing was changed). Pass --install-dir to choose another directory."
  fi
fi
if [ -e "${LINK}" ] || [ -L "${LINK}" ]; then
  if [ ! -L "${LINK}" ]; then
    die "refusing to replace ${LINK}: it is not a link omega made (nothing was changed). Pass --bin-dir to choose another directory."
  fi
  case "$(readlink "${LINK}")" in
    "${TARGET}"|"${INSTALL_DIR}/omega-launch.cjs") ;;
    *) die "refusing to replace ${LINK}: it points at $(readlink "${LINK}"), not at omega's install in ${INSTALL_DIR} (nothing was changed)" ;;
  esac
fi

STAGE="${TMP}/stage"
PACKAGE="${STAGE}/node_modules/@omega/cli"
mkdir -p "${PACKAGE}" "${STAGE}/node_modules/.bin"
tar -xzf "${TARBALL}" -C "${PACKAGE}" --strip-components=1 || die "could not extract the bundle"
[ -f "${PACKAGE}/omega-launch.cjs" ] || die "extracted bundle has no omega-launch.cjs"
if [ "${INSTALL_SOURCE}" = "github" ]; then
  grep -Eq '"name": *"@(omega/cli|future-agi/omega)"' "${PACKAGE}/package.json" 2>/dev/null \
    || die "extracted bundle is not the omega bundle (its package.json is not @omega/cli or @future-agi/omega)"
else
  grep -q '"name": *"@omega/cli"' "${PACKAGE}/package.json" 2>/dev/null \
    || die "extracted bundle is not the omega bundle (its package.json is not @omega/cli's)"
fi
chmod +x "${PACKAGE}/omega-launch.cjs" 2>/dev/null || true
cat > "${STAGE}/node_modules/.bin/omega" <<'EOF' || die "could not write the staged launcher"
#!/bin/sh
set -eu
_omega_self="$0"
while [ -L "$_omega_self" ]; do
  _omega_link="$(readlink "$_omega_self")"
  case "$_omega_link" in
    /*) _omega_self="$_omega_link" ;;
    *) _omega_self="$(dirname "$_omega_self")/$_omega_link" ;;
  esac
done
_omega_dir="$(CDPATH= cd -- "$(dirname "$_omega_self")" && pwd -P)"
exec node -- "${_omega_dir}/../@omega/cli/omega-launch.cjs" "$@"
EOF
chmod 0755 "${STAGE}/node_modules/.bin/omega" || die "could not make the staged launcher executable"
printf 'omega-cli-install-owner-v1\nid=%s\ninstall=%s\ncommand=%s\ntarget=%s\n' \
  "${INSTALL_ID}" "${INSTALL_DIR}" "${LINK}" "${TARGET}" > "${STAGE}/.omega-install-owner"
printf 'omega-release-source-v1\nbase=%s\nchannel=%s\n' "${RECORDED_BASE_URL}" "${RECORDED_CHANNEL}" > "${STAGE}/.omega-release-source"

# Require Node 22.18+ before linking or reporting success; fail non-zero so scripted/CI installs never see a false success.
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  NODE_MINOR="$(node -p 'process.versions.node.split(".")[1]' 2>/dev/null || echo 0)"
  if [ "${NODE_MAJOR}" -gt "${MIN_NODE_MAJOR}" ] 2>/dev/null || \
     { [ "${NODE_MAJOR}" -eq "${MIN_NODE_MAJOR}" ] 2>/dev/null && [ "${NODE_MINOR}" -ge "${MIN_NODE_MINOR}" ] 2>/dev/null; }; then
    _ver_err="$(node -- "${PACKAGE}/omega-launch.cjs" --version 2>&1 >/dev/null)" || \
      warn "the staged build did not pass its --version check on this Node${_ver_err:+: ${_ver_err}}"
  else
    die "Node.js ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}+ is required to run omega (found $(node -v 2>/dev/null || echo unknown)). Install Node 22.18+ (e.g. nvm install 22 or https://nodejs.org) or use Homebrew (brew install future-agi/tap/omega) and retry.$(linux_libc_hint)"
  fi
else
  die "Node.js was not found. omega requires Node.js ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}+ to run. Install Node 22.18+ (e.g. nvm install 22 or https://nodejs.org) or use Homebrew (brew install future-agi/tap/omega) and retry.$(linux_libc_hint)"
fi

# Stage inside a non-predictable mktemp directory beside INSTALL_DIR so every rename is same-filesystem (atomic).
SWAP_TMP="$(mktemp -d "${PARENT}/.omega-swap.XXXXXX")" || die "could not create staging dir in ${PARENT}"
NEWDIR="${SWAP_TMP}/new"
OLD="${SWAP_TMP}/prev"
mv "${STAGE}" "${NEWDIR}" || die "could not stage into ${SWAP_TMP}"
if [ -e "${INSTALL_DIR}" ] || [ -L "${INSTALL_DIR}" ]; then
  mv "${INSTALL_DIR}" "${OLD}" || die "could not move the previous install aside"
fi
if ! mv "${NEWDIR}" "${INSTALL_DIR}"; then
  if [ -d "${OLD}" ]; then mv "${OLD}" "${INSTALL_DIR}" 2>/dev/null || true; fi
  die "could not move the new install into ${INSTALL_DIR}"
fi
rm -rf "${SWAP_TMP}" 2>/dev/null || true
SWAP_TMP=""

# ── 7. Link `omega` onto PATH atomically (temp symlink + rename), with install.sh's link receipt beside it ──
LINK_STAGE_DIR="$(mktemp -d "${BIN_DIR}/.omega-link.XXXXXX")" || die "could not create link staging dir in ${BIN_DIR}"
LINK_TMP="${LINK_STAGE_DIR}/omega"
ln -s "${TARGET}" "${LINK_TMP}" || { rm -rf "${LINK_STAGE_DIR}" 2>/dev/null || true; die "could not stage link ${LINK_TMP} -> ${TARGET}"; }
mv -f "${LINK_TMP}" "${LINK}" || { rm -rf "${LINK_STAGE_DIR}" 2>/dev/null || true; die "could not link ${LINK} -> ${TARGET}"; }
rmdir "${LINK_STAGE_DIR}" 2>/dev/null || true
printf 'omega-cli-link-owner-v1\nid=%s\ninstall=%s\ncommand=%s\ntarget=%s\n' \
  "${INSTALL_ID}" "${INSTALL_DIR}" "${LINK}" "${TARGET}" > "${LINK_OWNER}" || die "could not write ${LINK_OWNER}"

ok "installed omega ${VERSION}: ${LINK} -> ${TARGET}"
case ":${PATH}:" in
  *":${BIN_DIR}:"*) ;;
  *)
    warn "${BIN_DIR} is not on your PATH. Add it:"
    # shellcheck disable=SC2016  # $PATH is meant to stay literal in the printed export line
    printf '    export PATH="%s:$PATH"\n' "${BIN_DIR}"
    ;;
esac
echo
say "Next:"
echo "    omega setup      # connect a model (guided)"
echo "    omega chat       # start the terminal chat experience"
echo "    omega update     # check ${RECORDED_BASE_URL} for a newer build; omega update --yes installs it"
