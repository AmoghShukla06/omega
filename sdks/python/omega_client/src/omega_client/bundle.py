"""`archive` is gzip of the deterministic tar; `content_sha256` matches the JS bundler exactly.
`sha256` of the archive may differ from the JS client's (Node and CPython ship different zlib builds);
the control plane verifies both digests and keys idempotency on `content_sha256`, so the same tree still dedupes.
Feed `deployment_request(name, bundle.archive, bundle.content_sha256, ...)`.
"""
from dataclasses import dataclass
import gzip
import hashlib
import json
import math
import os
import re
import stat


class BundleError(Exception):
    pass


@dataclass(frozen=True)
class ProjectBundle:
    root: str
    files: tuple
    excluded: tuple
    archive: bytes
    sha256: str
    content_sha256: str


# These tables and rules follow packages/agent-server/src/deploy/bundle.ts and secret-shapes.ts, so both clients send
# the same files and refuse the same projects. tests/bundle-vector-cases.json holds the shared cases; both clients run them.
_DIRECTORIES = {
    ".omega": "local-state", ".omega-artifacts": "local-state",
    "node_modules": "dependencies", ".venv": "dependencies", "venv": "dependencies",
    "__pycache__": "local-state", ".pytest_cache": "local-state", "dist": "local-state",
    ".next": "local-state", "coverage": "local-state",
    ".git": "version-control", ".hg": "version-control", ".svn": "version-control",
    "secrets": "secret", ".secrets": "secret", ".ssh": "secret", ".aws": "secret", ".kube": "secret",
}
_SECRET_NAMES = frozenset((
    ".npmrc", ".netrc", ".pypirc", ".htpasswd", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519",
    "credentials.json", "token.json", "secrets.json", "secrets.yaml", "secrets.yml",
    "kubeconfig", "kubeconfig.yaml", "kubeconfig.yml",
))
# JS /i (without /u) folds ASCII only here; its $ does not allow a final newline.
_SECRET_PATTERNS = tuple(re.compile(pattern, re.IGNORECASE | re.ASCII) for pattern in (
    r"^credentials[^/]*\.json\Z",
    r"\.tfstate(?:\.backup)?\Z",
    r"\.tfvars(?:\.json)?\Z",
    r"\.(?:pem|key|p12|pfx|jks|keystore)\Z",
))
_JSON_NAME = re.compile(r"\.json\Z", re.IGNORECASE | re.ASCII)
_SERVICE_ACCOUNT = re.compile(r"(?:^|[-_.])service[-_]?account(?:[-_.]|\Z)", re.IGNORECASE | re.ASCII)


def file_exclusion(name):
    """Why a file is never bundled, or None when it is."""
    if name in (".DS_Store", "Thumbs.db"):
        return "os"
    lower = name.lower()
    if (lower in (".env", ".envrc") or lower.startswith(".env.")) and lower != ".env.example":
        return "secret"
    if lower == ".dev.vars" or lower.startswith(".dev.vars."):
        return "secret"
    if lower in _SECRET_NAMES or any(pattern.search(name) for pattern in _SECRET_PATTERNS):
        return "secret"
    if _JSON_NAME.search(name) and _SERVICE_ACCOUNT.search(name[:-5]):
        return "secret"
    return None


def directory_exclusion(name):
    """Why a directory is never bundled, or None when it is."""
    return _DIRECTORIES.get(name)


def is_excluded_from_bundle(relative_path):
    """True when a project-relative path is left out of every bundle by its name."""
    parts = [part for part in relative_path.split("/") if part not in ("", ".")]
    return (any(directory_exclusion(part) is not None for part in parts[:-1]) or
            bool(parts and (file_exclusion(parts[-1]) is not None or directory_exclusion(parts[-1]) is not None)))


_CONFIG_MAX_BYTES = 1024 * 1024


def _read_text(path):
    # Undecodable bytes become U+FFFD and a byte-order mark is kept, as the JS client reads these files.
    with open(path, "rb") as source:
        return source.read().decode("utf-8", "replace")


def _refuse_constant(name):
    raise ValueError(f"{name} is not JSON")


def _langgraph_env_file(root):
    """The project-relative path of the dotenv file langgraph.json `env` names, or None. It is left out whatever its name."""
    config = os.path.join(root, "langgraph.json")
    try:
        info = os.lstat(config)
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(info.st_mode):
        return None
    # A config that cannot be read cannot say which file is its dotenv file: refuse the bundle instead of guessing.
    try:
        if info.st_size > _CONFIG_MAX_BYTES:
            raise ValueError("too large")
        parsed = json.loads(_read_text(config), parse_constant=_refuse_constant, parse_int=float)
    except (OSError, ValueError, RecursionError):
        raise BundleError("langgraph.json exists but cannot be read as JSON, so the bundle cannot tell which file is its env file. Fix langgraph.json and deploy again.") from None
    setting = parsed.get("env") if isinstance(parsed, dict) else None
    if not isinstance(setting, str) or setting == "":
        return None
    try:
        relative = os.path.relpath(os.path.join(root, setting), root)
    except ValueError:  # another Windows drive
        return None
    if relative in (os.curdir, os.pardir) or relative.startswith(os.pardir + os.sep):
        return None
    return relative.replace(os.sep, "/")


# What JS trim() removes; str.strip() leaves the byte-order mark and removes some control characters.
_JS_SPACE = ("\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
             "\u2028\u2029\u202f\u205f\u3000\ufeff")
_JS_DOT = "[^\\n\\r\\u2028\\u2029]"  # JS `.` without /s


# The literal secret shapes a bundle refuses in a file's text, and the words the refusal names each by. The patterns and
# flags are the JavaScript client's, character for character; the test compares the two tables.
_CONTENT_RULES = (
    (r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----", "", "an embedded private key"),
    (r"\bsk-(?:ant-|proj-|live-|test-)[A-Za-z0-9_-]{16,}", "", "an API key"),
    (r"\b(?:sk|rk)_live_[A-Za-z0-9]{16,}", "", "a live API key"),
    (r"\bwhsec_[A-Za-z0-9_-]{16,}", "", "a webhook secret"),
    (r"\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}", "", "a GitHub token"),
    (r"\bgithub_pat_[A-Za-z0-9_]{20,}", "", "a GitHub personal access token"),
    (r"\bglpat-[A-Za-z0-9_-]{16,}", "", "a GitLab token"),
    (r"\bhf_[A-Za-z0-9]{20,}", "", "a Hugging Face token"),
    (r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b", "", "an AWS access key id"),
    (r"\bAIza[0-9A-Za-z_-]{35}\b", "", "a Google API key"),
    (r"\bxox[baprs]-[A-Za-z0-9-]{16,}", "", "a Slack token"),
    (r"\bnpm_[A-Za-z0-9]{36}\b", "", "an npm token"),
    (r"\b(?:postgres(?:ql)?|rediss?|mongodb(?:\+srv)?):\/\/[^/\s:@]+:[^/\s@]+@", "i",
     "a connection URI with an embedded password"),
)
# ASCII keeps \b and letter case as JS has them; JS \s also covers the Unicode spaces of _JS_SPACE.
_CONTENT_PATTERNS = tuple((re.compile(source.replace(r"\s", _JS_SPACE), re.ASCII | (re.IGNORECASE if "i" in flags else 0)), label)
                          for source, flags, label in _CONTENT_RULES)


def _decoded_text(content):
    """The text of a file: UTF-8, or UTF-16 with a byte-order mark or the NUL bytes of UTF-16 text in its first 8 KiB.
    None for other binary data."""
    head = content[:8192]
    if b"\0" not in head:
        return content.decode("utf-8", "replace")
    even = content[:len(content) - len(content) % 2]
    if head.startswith(b"\xff\xfe"):
        return even.decode("utf-16-le", "surrogatepass")
    if head.startswith(b"\xfe\xff"):
        return even.decode("utf-16-be", "surrogatepass")
    # ASCII in UTF-16 puts a NUL in every other byte: after the character (little endian) or before it (big endian).
    units = len(head) // 2
    first, second = head[:units * 2:2].count(0), head[1:units * 2:2].count(0)
    if second * 2 > units and first * 8 < units:
        return even.decode("utf-16-le", "surrogatepass")
    if first * 2 > units and second * 8 < units:
        return even.decode("utf-16-be", "surrogatepass")
    return None


def _content_secret(path, content):
    """The words for the first secret shape in a bundled file's text, or None. Example files are not read."""
    name = path.rsplit("/", 1)[-1].lower()
    if name == ".env.example" or name.endswith((".sample", ".template")):
        return None
    text = _decoded_text(content)
    return None if text is None else next((label for pattern, label in _CONTENT_PATTERNS if pattern.search(text)), None)


def _allowed_path(path):
    path = path.replace("\\", "/")
    return (path[2:] if path.startswith("./") else path).lstrip("/")


def _code_units(text):
    """`text` with one character per UTF-16 code unit, which is what a JS pattern without /u matches."""
    if all(ord(char) <= 0xFFFF for char in text):
        return text
    data = text.encode("utf-16-le", "surrogatepass")
    return "".join(chr(data[at] | data[at + 1] << 8) for at in range(0, len(data), 2))


def _character_class(pattern, start):
    """The class that opens at `start` (one path character, never `/`) and its end, or None when it never closes."""
    index = start + 1
    negated = pattern[index:index + 1] in ("!", "^")
    if negated:
        index += 1
    members = []
    first = True
    while index < len(pattern):
        char = pattern[index]
        if char == "]" and not first:
            body = "".join(members)
            return (f"[^/{body}]" if negated else f"(?!/)[{body}]"), index
        first = False
        if char == "\\" and index + 1 < len(pattern):
            index += 1
            char = pattern[index]
        if pattern[index + 1:index + 2] == "-" and index + 2 < len(pattern) and pattern[index + 2] != "]":
            high = pattern[index + 2]
            index += 2
            if high == "\\" and index + 1 < len(pattern):
                index += 1
                high = pattern[index]
            if high < char:
                raise BundleError(f"An ignore pattern has the range {char}-{high}, which runs backwards; fix .dockerignore or .omegaignore.")
            members.append(f"{re.escape(char)}-{re.escape(high)}")
        else:
            members.append(re.escape(char))
        index += 1
    return None


def _glob_source(pattern):
    """One ignore line as a regular expression body: `*`, `**`, `?`, classes and backslash escapes."""
    out = []
    index = 0
    while index < len(pattern):
        char = pattern[index]
        if pattern.startswith("**/", index):
            out.append(f"(?:{_JS_DOT}*/)?")
            index += 2
        elif pattern.startswith("**", index):
            out.append(f"{_JS_DOT}*")
            index += 1
        elif char == "*":
            out.append("[^/]*")
        elif char == "?":
            out.append("[^/]")
        elif char == "\\" and index + 1 < len(pattern):
            index += 1
            out.append(re.escape(pattern[index]))
        elif char == "[" and (parsed := _character_class(pattern, index)) is not None:
            out.append(parsed[0])
            index = parsed[1]
        else:
            out.append(re.escape(char))
        index += 1
    return "".join(out)


def _ignore_rules(root):
    """(negated, directory only, pattern) for each line of the root .dockerignore, then the root .omegaignore."""
    rules = []
    for filename in (".dockerignore", ".omegaignore"):
        path = os.path.join(root, filename)
        try:
            info = os.lstat(path)
            if not stat.S_ISREG(info.st_mode) or info.st_size > _CONFIG_MAX_BYTES:
                continue
            raw = _read_text(path)
        except OSError:
            continue
        for raw_line in raw.split("\n"):
            line = _code_units(raw_line).strip(_JS_SPACE)
            if line == "" or line.startswith("#"):
                continue
            negated = line.startswith("!")
            body = line[1:].strip(_JS_SPACE) if negated else line
            if body == "":
                continue
            directory_only = body.endswith("/")
            body = body.rstrip("/")
            # A re-include matches from the project root only: it never re-includes a file in a folder.
            anchored = negated or "/" in body
            body = body.lstrip("/")
            if body == "":
                continue
            start = "^" if anchored else "(?:^|/)"
            rules.append((negated, directory_only, re.compile(f"{start}{_glob_source(body)}(?:/{_JS_DOT}*)?\\Z")))
    return rules


def _ignored(rules, relative, is_directory):
    relative = _code_units(relative)
    ignored = False
    for negated, directory_only, pattern in rules:
        # A directory-only rule reaches a file through a folder above it, never a file at the root.
        if directory_only and not is_directory and "/" not in relative:
            continue
        if pattern.search(relative):
            ignored = not negated
    return ignored


def _split_path(path):
    if not path or path.startswith("/") or any(part in ("", ".", "..") for part in path.split("/")):
        raise BundleError(f"A bundle path must be relative and plain: {json.dumps(path, ensure_ascii=False)}")
    encoded = path.encode("utf-8")
    if len(encoded) <= 100:
        return encoded, b""
    for index, byte in enumerate(encoded):
        if byte == 47 and index <= 155 and len(encoded) - index - 1 <= 100:
            return encoded[index + 1:], encoded[:index]
    raise BundleError(f"A bundle path is too long for a tar header (255 bytes, a file name 100): {path}")


def _octal(block, offset, length, value):
    digits = format(value, "o")
    if len(digits) > length - 1:
        raise BundleError(f"A tar field cannot hold {value}")
    block[offset:offset + length] = (digits.rjust(length - 1, "0") + "\0").encode("ascii")


def write_tar(entries):
    """Write mappings with path (str), data (bytes), executable (bool), in the given order."""
    parts = []
    for entry in entries:
        name, prefix = _split_path(entry["path"])
        data = entry["data"]
        block = bytearray(512)
        block[:len(name)] = name
        for offset, length, value in ((100, 8, 0o755 if entry["executable"] else 0o644),
                                      (108, 8, 0), (116, 8, 0), (124, 12, len(data)), (136, 12, 0)):
            _octal(block, offset, length, value)
        block[148:156] = b" " * 8
        block[156] = 0x30
        block[257:265] = b"ustar\x0000"
        block[345:345 + len(prefix)] = prefix
        block[148:156] = f"{sum(block):06o}\0 ".encode("ascii")
        parts.extend((bytes(block), data, b"\0" * ((-len(data)) % 512)))
    return b"".join(parts) + b"\0" * 1024


def bundle_project(root, *, max_bytes=100 * 1024 * 1024, max_files=20000, allow_secret_files=()) -> ProjectBundle:
    """Bundle the folder. A file whose text looks like it holds a secret raises BundleError; `allow_secret_files` names
    project-relative paths that are bundled without that check, as `omega deploy --allow-secret-file` does."""
    if isinstance(allow_secret_files, str):
        raise BundleError("allow_secret_files is a list of project-relative paths, not one string.")
    absolute = os.path.abspath(root)
    allowed = {_allowed_path(path) for path in allow_secret_files}
    entries: list[dict] = []
    excluded: list[tuple] = []
    total = 0
    dotenv_file = _langgraph_env_file(absolute)
    rules = _ignore_rules(absolute)
    # A re-include can name a file in an ignored folder, so folders are only skipped whole when there is none.
    skip_folders = bool(rules) and not any(negated for negated, _, _ in rules)

    def walk(directory, relative):
        nonlocal total
        for name in sorted(os.listdir(directory), key=lambda value: value.encode("utf-16-be", "surrogatepass")):
            full = os.path.join(directory, name)
            rel = f"{relative}/{name}" if relative else name
            info = os.lstat(full)
            if stat.S_ISLNK(info.st_mode):
                reason = directory_exclusion(name)
                if reason is not None:
                    excluded.append((rel + "/", reason))
                    continue
                raise BundleError(f"The project has a symbolic link, which a bundle does not follow: {rel}. Copy the file in instead.")
            if stat.S_ISDIR(info.st_mode):
                reason = directory_exclusion(name)
                if reason is None and skip_folders and _ignored(rules, rel, True):
                    reason = "local-state"
                if reason is not None:
                    excluded.append((rel + "/", reason))
                else:
                    walk(full, rel)
                continue
            if not stat.S_ISREG(info.st_mode):
                raise BundleError(f"The project has {rel}, which is neither a file nor a directory.")
            reason = file_exclusion(name)
            if reason is None and rel == dotenv_file:
                reason = "secret"
            if reason is None and _ignored(rules, rel, False):
                reason = "local-state"
            if reason is not None:
                excluded.append((rel, reason))
                continue
            total += info.st_size
            if total > max_bytes:
                raise BundleError(f"The project is larger than {math.floor(max_bytes / 1024 / 1024 + 0.5)} MB without its excluded files; a bundle holds source, not data.")
            if len(entries) + 1 > max_files:
                raise BundleError(f"The project has more than {max_files} files; a bundle holds source, not data.")
            with open(full, "rb") as source:
                data = source.read()
            label = None if _allowed_path(rel) in allowed else _content_secret(rel, data)
            if label is not None:
                raise BundleError(f"Refusing to bundle {rel}: it appears to contain {label}. Remove the secret from project files and pass it with --secret NAME or --env-file instead.")
            entries.append({"path": rel, "data": data, "executable": bool(info.st_mode & 0o111)})

    walk(absolute, "")
    if not entries:
        raise BundleError(f"Nothing to bundle in {absolute}.")
    tar = write_tar(entries)
    gz = bytearray(gzip.compress(tar, compresslevel=9, mtime=0))
    gz[9] = 0xff
    archive = bytes(gz)
    return ProjectBundle(absolute, tuple((entry["path"], len(entry["data"]), entry["executable"]) for entry in entries),
                         tuple(excluded), archive, hashlib.sha256(archive).hexdigest(), hashlib.sha256(tar).hexdigest())
