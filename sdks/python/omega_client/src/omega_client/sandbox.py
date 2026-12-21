"""Ergonomic Python Sandbox SDK and declarative SandboxImage builder for Omega Sandboxes.

Zero external dependencies: built strictly on the Python 3.10+ standard library.
Targets the real Omega Enterprise Sandbox API (`/workspace/sandboxes*`) with
`x-omega-workspace` and `x-omega-org` scoping headers, live SSE command streaming,
chunk-boundary-safe secret redaction, bidirectional workspace files + watch,
stateful lifecycle (`pause`, `resume`, `hibernate`, `snapshot_*`, `fork`),
persistent shared volumes (where the deployment serves them), and deterministic
`with` / `async with` cleanup.

Shared volumes: no released Omega deployment serves the ``/workspace/sandboxes/volumes``
routes yet. The ``volume_*`` methods are kept for deployments that add a volume backend;
on every other deployment they raise ``SandboxError`` with ``code="volumes_unavailable"``.
"""
from __future__ import annotations

import asyncio
import base64
import dataclasses
import hashlib
import io
import json
import os
import posixpath
import re
import shlex
import socket
import threading
import time
from collections.abc import AsyncIterator, Iterable, Iterator, Mapping, Sequence
from http.client import HTTPException
from pathlib import Path
from typing import Any, BinaryIO, Literal, Optional, Union
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

__all__ = [
    "AsyncSandbox",
    "AsyncSandboxFiles",
    "BuiltSandboxImage",
    "ExecResult",
    "ExecStreamEvent",
    "FileEntry",
    "FileWatchEvent",
    "PortInfo",
    "Sandbox",
    "SandboxError",
    "SandboxFiles",
    "SandboxImage",
    "SandboxImageStep",
    "SandboxInfo",
    "SandboxLogEntry",
    "SandboxMetrics",
    "SnapshotInfo",
    "VolumeInfo",
    "VolumeMount",
]

_SAFE_IMAGE_REF = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$")
_SAFE_PKG_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:+/@~^<>=,-]{0,127}$")
_SAFE_ENV_KEY = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,127}$")
_SAFE_PATH = re.compile(r"^[^\0\r\n]{1,512}$")
_SAFE_VERSION = re.compile(r"^[0-9]+(?:\.[0-9]+){0,2}$")
_DEFAULT_BASE_URL = "http://127.0.0.1:8080"
_REDACTION_MARKER = "[REDACTED:SENSITIVE_ENV]"


class SandboxError(Exception):
    """Typed error raised by Sandbox and SandboxImage operations."""

    def __init__(
        self,
        message: str,
        *,
        status: Optional[int] = None,
        code: str = "sandbox_error",
        detail: Optional[dict[str, Any]] = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.status = status
        self.code = code
        self.detail = detail or {}


# Refusal codes a gateway returns when the volume route itself is not served
# (as opposed to a real credential problem or a missing volume).
_VOLUME_ROUTE_REFUSAL_CODES = frozenset(
    {
        "route_not_in_manifest",
        "route_not_allowed",
        "host_delegation_scope_denied",
        "volumes_unavailable",
        "not_implemented",
    }
)

VOLUMES_UNAVAILABLE_MESSAGE = (
    "Shared volumes are not available on this deployment: it does not serve the "
    "/workspace/sandboxes/volumes routes."
)


def _volumes_unavailable(err: SandboxError, *, collection_route: bool) -> bool:
    """True when ``err`` means the deployment does not serve volume routes at all."""
    if err.code in _VOLUME_ROUTE_REFUSAL_CODES:
        return True
    if err.status in (405, 501):
        return True
    # A 404 on the collection route means the route is missing; a 404 on
    # /volumes/{id} is a genuine "volume not found" and is left alone.
    return collection_route and err.status == 404


def _volume_json_request(
    http: "_SandboxHttp",
    method: str,
    path: str,
    *,
    payload: Any = None,
    collection_route: bool,
) -> dict[str, Any]:
    try:
        return http.json_request(method, path, payload=payload)
    except SandboxError as err:
        if _volumes_unavailable(err, collection_route=collection_route):
            detail = dict(err.detail)
            detail.setdefault("upstream_code", err.code)
            raise SandboxError(
                VOLUMES_UNAVAILABLE_MESSAGE,
                status=err.status,
                code="volumes_unavailable",
                detail=detail,
            ) from err
        raise


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[override]
        return None


_OPENER = build_opener(ProxyHandler({}), _NoRedirect())


def _shq(value: str) -> str:
    """POSIX single-quote matching TypeScript SandboxImageBuilder `shq`."""
    return "'" + value.replace("'", "'\"'\"'") + "'"


def _flatten_strings(items: Sequence[Union[str, Iterable[str]]]) -> list[str]:
    out: list[str] = []
    for item in items:
        if isinstance(item, str):
            out.append(item)
        elif isinstance(item, Iterable):
            for sub in item:
                if not isinstance(sub, str):
                    raise SandboxError("Expected string items.", code="validation")
                out.append(sub)
        else:
            raise SandboxError("Expected string items.", code="validation")
    return out


def _assert_clean(value: str, label: str, pattern: re.Pattern[str]) -> str:
    if not isinstance(value, str) or not pattern.fullmatch(value):
        raise SandboxError(f"Invalid {label} in SandboxImage.", code="validation")
    return value


def _assert_packages(packages: Sequence[Union[str, Iterable[str]]], ecosystem: str) -> tuple[str, ...]:
    flat = _flatten_strings(packages)
    if not flat:
        raise SandboxError(f"{ecosystem} install requires at least one package.", code="validation")
    cleaned = sorted({_assert_clean(pkg.strip(), f"{ecosystem} package", _SAFE_PKG_NAME) for pkg in flat})
    return tuple(cleaned)


@dataclasses.dataclass(frozen=True)
class SandboxImageStep:
    """One immutable declarative image build step."""

    kind: Literal["apt", "pip", "uv", "npm", "cargo", "go", "workdir", "env", "copy", "run", "expose"]
    packages: tuple[str, ...] = ()
    dir: Optional[str] = None
    entries: tuple[tuple[str, str], ...] = ()
    source: Optional[str] = None
    destination: Optional[str] = None
    command: Optional[str] = None
    ports: tuple[int, ...] = ()


@dataclasses.dataclass(frozen=True)
class BuiltSandboxImage:
    """Rendered declarative sandbox image specification with deterministic OCI content digest."""

    base_image: str
    dockerfile: str
    content_digest: str
    steps: tuple[SandboxImageStep, ...]
    exposed_ports: tuple[int, ...]


class SandboxImage:
    """Immutable fluent declarative container image builder (Modal-parity ergonomics).

    Example:
        img = (
            SandboxImage.from_registry("python:3.12-slim")
            .apt_install("git", "curl")
            .pip_install("numpy", "pandas")
            .env(PYTHONUNBUFFERED="1")
            .workdir("/workspace")
            .run_commands("python3 --version")
        )
        dockerfile = img.to_dockerfile()
        digest = img.content_digest()  # "sha256:..."
    """

    def __init__(self, base_image: str, steps: tuple[SandboxImageStep, ...] = ()) -> None:
        self._base_image = _assert_clean(base_image.strip(), "base image", _SAFE_IMAGE_REF)
        self._steps = tuple(steps)

    @property
    def base_image(self) -> str:
        return self._base_image

    @property
    def steps(self) -> tuple[SandboxImageStep, ...]:
        return self._steps

    @classmethod
    def from_registry(cls, image: str) -> SandboxImage:
        """Start from any OCI registry image reference (tagged or digest-pinned)."""
        return cls(image)

    @classmethod
    def from_base(cls, image: str) -> SandboxImage:
        """Alias for :meth:`from_registry`."""
        return cls(image)

    @classmethod
    def debian_slim(cls, python_version: Optional[str] = None) -> SandboxImage:
        """Convenience Debian Bookworm slim base (optionally Python 3.x slim)."""
        if python_version is None:
            return cls("debian:bookworm-slim")
        ver = _assert_clean(python_version.strip(), "python version", _SAFE_VERSION)
        return cls(f"python:{ver}-slim-bookworm")

    @classmethod
    def node_slim(cls, node_version: str = "22") -> SandboxImage:
        """Convenience Node.js Debian Bookworm slim base."""
        ver = _assert_clean(node_version.strip(), "node version", _SAFE_VERSION)
        return cls(f"node:{ver}-bookworm-slim")

    def apt_install(self, *packages: Union[str, Iterable[str]]) -> SandboxImage:
        """Install Debian packages with `apt-get` and clean apt lists."""
        pkgs = _assert_packages(packages, "apt")
        return SandboxImage(self._base_image, self._steps + (SandboxImageStep(kind="apt", packages=pkgs),))

    def pip_install(self, *packages: Union[str, Iterable[str]]) -> SandboxImage:
        """Install Python packages with `python3 -m pip install --no-cache-dir`."""
        pkgs = _assert_packages(packages, "pip")
        return SandboxImage(self._base_image, self._steps + (SandboxImageStep(kind="pip", packages=pkgs),))

    def uv_install(self, *packages: Union[str, Iterable[str]]) -> SandboxImage:
        """Install Python packages with `uv pip install --system --no-cache`."""
        pkgs = _assert_packages(packages, "uv")
        return SandboxImage(self._base_image, self._steps + (SandboxImageStep(kind="uv", packages=pkgs),))

    def npm_install(self, *packages: Union[str, Iterable[str]]) -> SandboxImage:
        """Install global Node packages with `npm install -g`."""
        pkgs = _assert_packages(packages, "npm")
        return SandboxImage(self._base_image, self._steps + (SandboxImageStep(kind="npm", packages=pkgs),))

    def cargo_install(self, *packages: Union[str, Iterable[str]]) -> SandboxImage:
        """Install Rust crates with `cargo install --locked`."""
        pkgs = _assert_packages(packages, "cargo")
        return SandboxImage(self._base_image, self._steps + (SandboxImageStep(kind="cargo", packages=pkgs),))

    def go_install(self, *packages: Union[str, Iterable[str]]) -> SandboxImage:
        """Install Go tools with `go install`."""
        pkgs = _assert_packages(packages, "go")
        return SandboxImage(self._base_image, self._steps + (SandboxImageStep(kind="go", packages=pkgs),))

    @classmethod
    def from_dockerfile(cls, dockerfile_or_path: Union[str, os.PathLike[str]], *, is_file_path: bool = False) -> BuiltSandboxImage:
        """Parse a Dockerfile string or path into a content-addressed BuiltSandboxImage."""
        from .sandbox_extras import image_from_dockerfile
        return image_from_dockerfile(dockerfile_or_path, is_file_path=is_file_path)

    @classmethod
    def from_template(cls, template_id: str) -> BuiltSandboxImage:
        """Return a built specification for one of Omega's 6 curated frontier templates."""
        from .sandbox_extras import get_frontier_template
        tpl = get_frontier_template(template_id)
        return BuiltSandboxImage(
            base_image=tpl.base_image,
            dockerfile=tpl.dockerfile,
            content_digest=tpl.content_digest,
            steps=(),
            exposed_ports=tpl.exposed_ports,
        )

    @classmethod
    def python_ml(cls) -> BuiltSandboxImage:
        return cls.from_template("python-ml")

    @classmethod
    def node_fullstack(cls) -> BuiltSandboxImage:
        return cls.from_template("node-fullstack")

    @classmethod
    def rust_systems(cls) -> BuiltSandboxImage:
        return cls.from_template("rust-systems")

    @classmethod
    def go_cloud(cls) -> BuiltSandboxImage:
        return cls.from_template("go-cloud")

    @classmethod
    def browser_playwright(cls) -> BuiltSandboxImage:
        return cls.from_template("browser-playwright")

    @classmethod
    def gpu_cuda(cls) -> BuiltSandboxImage:
        return cls.from_template("gpu-cuda")

    def workdir(self, path: str) -> SandboxImage:
        """Set container working directory (`WORKDIR`). Must be an absolute path."""
        clean = _assert_clean(path.strip(), "workdir", _SAFE_PATH)
        if not clean.startswith("/"):
            raise SandboxError("workdir must be an absolute container path.", code="validation")
        return SandboxImage(self._base_image, self._steps + (SandboxImageStep(kind="workdir", dir=clean),))

    def env(self, variables: Optional[Mapping[str, str]] = None, **kwargs: str) -> SandboxImage:
        """Set build/runtime environment variables (`ENV`)."""
        merged: dict[str, str] = {}
        if variables is not None:
            if not isinstance(variables, Mapping):
                raise SandboxError("env variables must be a mapping.", code="validation")
            for k, v in variables.items():
                merged[k] = v
        for k, v in kwargs.items():
            merged[k] = v
        entries: list[tuple[str, str]] = []
        for k in sorted(merged.keys()):
            v = merged[k]
            _assert_clean(k, "env key", _SAFE_ENV_KEY)
            if not isinstance(v, str) or "\0" in v or "\r" in v or "\n" in v:
                raise SandboxError(f"Invalid env value for {k}.", code="validation")
            entries.append((k, v))
        if not entries:
            return self
        return SandboxImage(self._base_image, self._steps + (SandboxImageStep(kind="env", entries=tuple(entries)),))

    def copy(self, source: str, destination: str) -> SandboxImage:
        """Copy files from the build context into the image (`COPY`)."""
        src = _assert_clean(source.strip(), "copy source", _SAFE_PATH)
        dst = _assert_clean(destination.strip(), "copy destination", _SAFE_PATH)
        if ".." in src.split("/") or ".." in src or src.startswith("/"):
            raise SandboxError("copy source must be a relative build-context path without '..'.", code="validation")
        return SandboxImage(
            self._base_image,
            self._steps + (SandboxImageStep(kind="copy", source=src, destination=dst),),
        )

    def run_commands(self, *commands: Union[str, Iterable[str]]) -> SandboxImage:
        """Append one or more single-line shell build commands (`RUN`)."""
        flat = _flatten_strings(commands)
        if not flat:
            return self
        added: list[SandboxImageStep] = []
        for cmd in flat:
            if not isinstance(cmd, str) or not cmd.strip() or "\0" in cmd or "\r" in cmd or "\n" in cmd:
                raise SandboxError("run_commands entries must be non-empty single-line shell commands.", code="validation")
            added.append(SandboxImageStep(kind="run", command=cmd.strip()))
        return SandboxImage(self._base_image, self._steps + tuple(added))

    def expose(self, *ports: int) -> SandboxImage:
        """Declare exposed service ports (`EXPOSE`)."""
        unique: list[int] = []
        seen: set[int] = set()
        for port in ports:
            if isinstance(port, bool) or not isinstance(port, int) or port < 1 or port > 65535:
                raise SandboxError(f"Invalid exposed port: {port!r}.", code="validation")
            if port not in seen:
                seen.add(port)
                unique.append(port)
        unique.sort()
        if not unique:
            return self
        return SandboxImage(self._base_image, self._steps + (SandboxImageStep(kind="expose", ports=tuple(unique)),))

    def to_dockerfile(self) -> str:
        """Render the canonical reproducible Dockerfile."""
        lines: list[str] = [
            f"FROM {self._base_image}",
            "ENV DEBIAN_FRONTEND=noninteractive",
        ]
        for step in self._steps:
            if step.kind == "apt":
                joined = " ".join(_shq(p) for p in step.packages)
                lines.append(
                    f"RUN apt-get update && apt-get install -y --no-install-recommends {joined} && rm -rf /var/lib/apt/lists/*"
                )
            elif step.kind == "pip":
                joined = " ".join(_shq(p) for p in step.packages)
                lines.append(f"RUN python3 -m pip install --no-cache-dir {joined}")
            elif step.kind == "uv":
                joined = " ".join(_shq(p) for p in step.packages)
                lines.append(f"RUN uv pip install --system --no-cache {joined}")
            elif step.kind == "npm":
                joined = " ".join(_shq(p) for p in step.packages)
                lines.append(f"RUN npm install -g --no-audit --no-fund {joined}")
            elif step.kind == "cargo":
                joined = " ".join(_shq(p) for p in step.packages)
                lines.append(f"RUN cargo install --locked {joined}")
            elif step.kind == "go":
                for p in step.packages:
                    lines.append(f"RUN go install {_shq(p)}")
            elif step.kind == "workdir":
                lines.append(f"WORKDIR {step.dir}")
            elif step.kind == "env":
                for k, v in step.entries:
                    lines.append(f"ENV {k}={json.dumps(v)}")
            elif step.kind == "copy":
                lines.append(f"COPY {json.dumps([step.source, step.destination], separators=(',', ':'))}")
            elif step.kind == "run":
                lines.append(f"RUN {step.command}")
            elif step.kind == "expose":
                lines.append(f"EXPOSE {' '.join(str(p) for p in step.ports)}")
        return "\n".join(lines) + "\n"

    def content_digest(self) -> str:
        """Compute deterministic OCI-format `sha256:<hex>` digest of the canonical Dockerfile."""
        dockerfile = self.to_dockerfile()
        return f"sha256:{hashlib.sha256(dockerfile.encode('utf-8')).hexdigest()}"

    @property
    def digest(self) -> str:
        """Shorthand property for :meth:`content_digest`."""
        return self.content_digest()

    def build(self) -> BuiltSandboxImage:
        """Return a frozen :class:`BuiltSandboxImage` specification with digest and exposed ports."""
        dockerfile = self.to_dockerfile()
        digest = f"sha256:{hashlib.sha256(dockerfile.encode('utf-8')).hexdigest()}"
        exposed = sorted({p for step in self._steps if step.kind == "expose" for p in step.ports})
        return BuiltSandboxImage(
            base_image=self._base_image,
            dockerfile=dockerfile,
            content_digest=digest,
            steps=self._steps,
            exposed_ports=tuple(exposed),
        )


class _StreamingSecretRedactor:
    """Chunk-boundary-safe secret redactor (handles arbitrary 1-byte chunk splits)."""

    def __init__(self, secrets: Sequence[str], marker: str = _REDACTION_MARKER) -> None:
        cleaned = sorted({s for s in secrets if isinstance(s, str) and len(s) > 0}, key=len, reverse=True)
        self._secrets = tuple(cleaned)
        self._marker = marker
        self._max_len = max((len(s) for s in cleaned), default=0)
        self._tail = ""
        self.redacted_count = 0

    def push(self, chunk: str) -> str:
        if not chunk:
            return ""
        if not self._secrets:
            return chunk
        buf = self._tail + chunk
        out: list[str] = []
        i = 0
        hold = self._max_len - 1
        n = len(buf)
        while i < n:
            matched: Optional[str] = None
            for secret in self._secrets:
                if buf.startswith(secret, i):
                    matched = secret
                    break
            if matched is not None:
                out.append(self._marker)
                self.redacted_count += 1
                i += len(matched)
                continue
            if n - i <= hold:
                # Keep trailing prefix that could start a secret across the next chunk boundary.
                rem = buf[i:]
                if any(s.startswith(rem) for s in self._secrets):
                    self._tail = rem
                    return "".join(out)
            out.append(buf[i])
            i += 1
        self._tail = ""
        return "".join(out)

    def flush(self) -> str:
        if not self._tail:
            return ""
        rem = self._tail
        self._tail = ""
        if not self._secrets:
            return rem
        out: list[str] = []
        i = 0
        n = len(rem)
        while i < n:
            matched: Optional[str] = None
            for secret in self._secrets:
                if rem.startswith(secret, i):
                    matched = secret
                    break
            if matched is not None:
                out.append(self._marker)
                self.redacted_count += 1
                i += len(matched)
            else:
                out.append(rem[i])
                i += 1
        return "".join(out)


@dataclasses.dataclass(frozen=True)
class SandboxInfo:
    id: str
    state: str
    name: Optional[str] = None
    template: Optional[str] = None
    image: Optional[str] = None
    network: Optional[str] = None
    created_at: Optional[str] = None
    isolation_statement: Optional[str] = None
    raw: dict[str, Any] = dataclasses.field(default_factory=dict)
    #: String labels set with ``Sandbox.create(metadata=...)``; filter on them with ``Sandbox.list(metadata=...)``.
    metadata: dict[str, str] = dataclasses.field(default_factory=dict)


@dataclasses.dataclass(frozen=True)
class ExecResult:
    exit_code: int
    stdout: str
    stderr: str
    output: str
    timed_out: bool = False
    exec_id: Optional[str] = None
    redacted_count: int = 0


@dataclasses.dataclass(frozen=True)
class ExecStreamEvent:
    event: str
    stream: Optional[Literal["stdout", "stderr"]] = None
    data: str = ""
    exit_code: Optional[int] = None
    timed_out: bool = False
    exec_id: Optional[str] = None


@dataclasses.dataclass(frozen=True)
class FileEntry:
    name: str
    path: str
    is_dir: bool
    size: int = 0
    mtime_ms: Optional[float] = None


@dataclasses.dataclass(frozen=True)
class FileWatchEvent:
    type: Literal["create", "modify", "delete", "rename"]
    path: str
    is_dir: bool = False
    size: int = 0
    mtime_ms: Optional[float] = None
    seq: int = 0
    previous_path: Optional[str] = None


@dataclasses.dataclass(frozen=True)
class SnapshotInfo:
    id: str
    sandbox_id: str
    name: Optional[str] = None
    created_at: Optional[str] = None
    size_bytes: Optional[int] = None
    raw: dict[str, Any] = dataclasses.field(default_factory=dict)


@dataclasses.dataclass(frozen=True)
class PortInfo:
    port: int
    service_id: Optional[str] = None
    name: Optional[str] = None
    state: Optional[str] = None
    url: Optional[str] = None
    raw: dict[str, Any] = dataclasses.field(default_factory=dict)


@dataclasses.dataclass(frozen=True)
class SandboxMetrics:
    sandbox_id: str
    cpu_percent: Optional[float] = None
    memory_used_bytes: Optional[int] = None
    memory_limit_bytes: Optional[int] = None
    disk_used_bytes: Optional[int] = None
    disk_limit_bytes: Optional[int] = None
    sampled_at: Optional[str] = None
    raw: dict[str, Any] = dataclasses.field(default_factory=dict)


@dataclasses.dataclass(frozen=True)
class SandboxLogEntry:
    action: str
    at: Optional[str] = None
    actor: Optional[str] = None
    message: Optional[str] = None
    raw: dict[str, Any] = dataclasses.field(default_factory=dict)


@dataclasses.dataclass(frozen=True)
class VolumeInfo:
    id: str
    name: str
    capacity_bytes: int
    state: str


@dataclasses.dataclass(frozen=True)
class VolumeMount:
    """Declarative persistent volume mount passed to ``Sandbox.create(..., volumes=[...])``.

    Only usable on a deployment that serves shared volumes; see ``Sandbox.volume_create``.
    """

    id: str
    mount_point: str = "/volumes/1"
    read_only: bool = False

    def to_wire(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "mountPoint": self.mount_point,
            "readOnly": bool(self.read_only),
        }


def _assert_safe_base_url(raw: str) -> str:
    parsed = urlsplit(raw.strip())
    host = (parsed.hostname or "").lower()
    is_loopback = host in ("localhost", "127.0.0.1", "::1") or host.startswith("127.")
    scheme_ok = parsed.scheme == "https" or (parsed.scheme == "http" and is_loopback)
    if not scheme_ok or not parsed.netloc or parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise SandboxError(
            "base_url must use HTTPS (or loopback HTTP) without credentials, query, or fragment.",
            code="validation",
        )
    return raw.strip().rstrip("/")


def _normalize_workspace_path(file_path: str) -> str:
    if not isinstance(file_path, str) or "\0" in file_path:
        raise SandboxError("Invalid workspace path.", code="validation")
    cleaned = file_path.strip().lstrip("/")
    if cleaned == "workspace":
        return ""
    if cleaned.startswith("workspace/"):
        cleaned = cleaned[len("workspace/"):]
    parts = [p for p in cleaned.split("/") if p not in ("", ".")]
    if any(p == ".." for p in parts):
        raise SandboxError("Workspace path must not traverse '..'.", code="validation")
    return "/".join(parts)


def _encode_rel_path(rel: str) -> str:
    return "/".join(quote(segment, safe="") for segment in rel.split("/") if segment)


def _extract_isolation_statement(record: dict[str, Any]) -> Optional[str]:
    provider = record.get("provider")
    if isinstance(provider, dict) and isinstance(provider.get("isolationStatement"), str):
        return provider["isolationStatement"]
    isolation = record.get("isolation")
    if isinstance(isolation, dict) and isinstance(isolation.get("statement"), str):
        return isolation["statement"]
    if isinstance(record.get("isolationStatement"), str):
        return record["isolationStatement"]
    return None


def _parse_sandbox_info(raw: Any) -> SandboxInfo:
    if not isinstance(raw, dict):
        raise SandboxError("Unexpected sandbox response shape.", code="api_error")
    record = raw.get("sandbox") if isinstance(raw.get("sandbox"), dict) else raw
    sbx_id = record.get("id")
    if not isinstance(sbx_id, str) or not sbx_id:
        raise SandboxError("Sandbox response omitted sandbox id.", code="api_error")
    return SandboxInfo(
        id=sbx_id,
        state=str(record.get("state") or "unknown"),
        name=record.get("name") if isinstance(record.get("name"), str) else None,
        template=record.get("template") if isinstance(record.get("template"), str) else None,
        image=record.get("image") if isinstance(record.get("image"), str) else None,
        network=record.get("network") if isinstance(record.get("network"), str) else None,
        created_at=record.get("createdAt") if isinstance(record.get("createdAt"), str) else None,
        isolation_statement=_extract_isolation_statement(record),
        raw=dict(record),
        metadata=_parse_metadata(record.get("metadata")),
    )


def _parse_metadata(raw: Any) -> dict[str, str]:
    if not isinstance(raw, dict):
        return {}
    return {k: v for k, v in raw.items() if isinstance(k, str) and isinstance(v, str)}


def _parse_snapshot_info(sandbox_id: str, raw: Any) -> SnapshotInfo:
    if not isinstance(raw, dict):
        raise SandboxError("Unexpected snapshot response shape.", code="api_error")
    snap = raw.get("snapshot") if isinstance(raw.get("snapshot"), dict) else raw
    snap_id = snap.get("id")
    if not isinstance(snap_id, str) or not snap_id:
        raise SandboxError("Snapshot response omitted snapshot id.", code="api_error")
    size = snap.get("sizeBytes")
    return SnapshotInfo(
        id=snap_id,
        sandbox_id=sandbox_id,
        name=snap.get("name") if isinstance(snap.get("name"), str) else None,
        created_at=snap.get("createdAt") if isinstance(snap.get("createdAt"), str) else None,
        size_bytes=int(size) if isinstance(size, (int, float)) else None,
        raw=dict(snap),
    )


def _parse_volume_info(raw: Any) -> VolumeInfo:
    if not isinstance(raw, dict):
        raise SandboxError("Unexpected volume response shape.", code="api_error")
    vol = raw.get("volume") if isinstance(raw.get("volume"), dict) else raw
    vol_id = vol.get("id")
    name = vol.get("name")
    cap = vol.get("capacityBytes")
    state = vol.get("state")
    if not isinstance(vol_id, str) or not isinstance(name, str) or not isinstance(cap, int):
        raise SandboxError("Volume response omitted required fields.", code="api_error")
    return VolumeInfo(id=vol_id, name=name, capacity_bytes=cap, state=str(state or "unknown"))


class _SandboxHttp:
    """Internal HTTP transport targeting Omega EE `/workspace/sandboxes*`."""

    def __init__(
        self,
        *,
        base_url: Optional[str] = None,
        token: Optional[str] = None,
        api_key: Optional[str] = None,
        fi_api_key: Optional[str] = None,
        fi_secret_key: Optional[str] = None,
        workspace_id: Optional[str] = None,
        org_id: Optional[str] = None,
        headers: Optional[Mapping[str, str]] = None,
        timeout: float = 60.0,
    ) -> None:
        raw_url = (
            base_url
            or os.environ.get("OMEGA_SANDBOX_API_URL")
            or os.environ.get("OMEGA_BASE_URL")
            or os.environ.get("OMEGA_URL")
            or _DEFAULT_BASE_URL
        )
        self.base_url = _assert_safe_base_url(raw_url)
        self.timeout = float(timeout)
        bearer = token or api_key or os.environ.get("FUTUREAGI_OMEGA_API_KEY") or os.environ.get("OMEGA_API_KEY")
        f_key = fi_api_key or os.environ.get("FI_API_KEY")
        f_sec = fi_secret_key or os.environ.get("FI_SECRET_KEY")
        ws = workspace_id or os.environ.get("OMEGA_WORKSPACE_ID") or os.environ.get("FI_WORKSPACE_ID")
        org = org_id or os.environ.get("OMEGA_ORG_ID") or os.environ.get("FI_ORGANIZATION_ID")

        hdrs: dict[str, str] = {}
        if bearer and bearer.strip():
            hdrs["Authorization"] = f"Bearer {bearer.strip()}"
        elif f_key and f_key.strip() and f_sec and f_sec.strip():
            hdrs["X-Api-Key"] = f_key.strip()
            hdrs["X-Secret-Key"] = f_sec.strip()
        if ws and ws.strip():
            hdrs["x-omega-workspace"] = ws.strip()
        if org and org.strip():
            hdrs["x-omega-org"] = org.strip()
        if headers:
            for k, v in headers.items():
                hdrs[str(k)] = str(v)
        self.headers = hdrs

    def _raise_http(self, status: int, body: bytes) -> None:
        text = body.decode("utf-8", errors="replace").strip()
        code = f"http_{status}"
        message = text[:300] or f"HTTP {status}"
        detail: dict[str, Any] = {}
        try:
            parsed = json.loads(text)
            if isinstance(parsed, dict):
                err = parsed.get("error") if isinstance(parsed.get("error"), dict) else parsed
                if isinstance(err.get("code"), str):
                    code = err["code"]
                if isinstance(err.get("message"), str):
                    message = err["message"]
                if isinstance(err.get("detail"), dict):
                    detail = dict(err["detail"])
        except ValueError:
            pass
        raise SandboxError(message, status=status, code=code, detail=detail)

    def open_raw(
        self,
        method: str,
        path: str,
        *,
        body: Optional[bytes] = None,
        extra_headers: Optional[Mapping[str, str]] = None,
        timeout: Optional[float] = None,
    ):
        hdrs = dict(self.headers)
        if extra_headers:
            hdrs.update(extra_headers)
        req = Request(f"{self.base_url}{path}", data=body, headers=hdrs, method=method)
        try:
            return _OPENER.open(req, timeout=self.timeout if timeout is None else timeout)
        except HTTPError as err:
            payload = err.read() if err.fp is not None else b""
            self._raise_http(err.code, payload)
        except (URLError, HTTPException, OSError, socket.timeout) as err:
            raise SandboxError(f"Sandbox request failed: {err}", code="transport_error") from err

    def json_request(
        self,
        method: str,
        path: str,
        *,
        payload: Any = None,
        extra_headers: Optional[Mapping[str, str]] = None,
        timeout: Optional[float] = None,
    ) -> dict[str, Any]:
        hdrs = dict(extra_headers or {})
        body: Optional[bytes] = None
        if payload is not None:
            body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
            hdrs.setdefault("Content-Type", "application/json")
        hdrs.setdefault("Accept", "application/json")
        with self.open_raw(method, path, body=body, extra_headers=hdrs, timeout=timeout) as resp:
            raw = resp.read()
            if not raw:
                return {}
            try:
                parsed = json.loads(raw.decode("utf-8"))
                return parsed if isinstance(parsed, dict) else {"data": parsed}
            except ValueError as err:
                raise SandboxError("Server returned invalid JSON.", status=resp.status, code="api_error") from err

    def bytes_request(
        self,
        method: str,
        path: str,
        *,
        body: Optional[bytes] = None,
        extra_headers: Optional[Mapping[str, str]] = None,
        timeout: Optional[float] = None,
    ) -> tuple[bytes, dict[str, str]]:
        with self.open_raw(method, path, body=body, extra_headers=extra_headers, timeout=timeout) as resp:
            raw = resp.read()
            resp_headers = {k.lower(): v for k, v in resp.headers.items()}
            return raw, resp_headers


def _build_command(command: str, args: Optional[Sequence[str]], cwd: Optional[str]) -> tuple[str, Optional[str]]:
    if not isinstance(command, str) or not command.strip():
        raise SandboxError("command must be a non-empty string.", code="validation")
    if args:
        cmdline = " ".join([shlex.quote(command)] + [shlex.quote(str(a)) for a in args])
    else:
        cmdline = command
    return cmdline, cwd


def _iter_sse_events(resp) -> Iterator[tuple[str, str]]:
    """Yield `(event_name, data_string)` pairs live from an HTTP SSE response."""
    event = "message"
    data_lines: list[str] = []
    # Read line-by-line without large read-ahead buffering so chunks arrive live.
    while True:
        raw_line = resp.readline()
        if not raw_line:
            break
        line = raw_line.decode("utf-8", errors="replace").rstrip("\r\n")
        if not line:
            if data_lines:
                yield event, "\n".join(data_lines)
                data_lines = []
            event = "message"
            continue
        if line.startswith(":"):
            continue
        field, sep, value = line.partition(":")
        if sep and value.startswith(" "):
            value = value[1:]
        if field == "event":
            event = value.strip() or "message"
        elif field == "data":
            data_lines.append(value)
    if data_lines:
        yield event, "\n".join(data_lines)


class SandboxFiles:
    """Workspace file operations (`ls`, `read`, `write`, `upload`, `download`, `rm`, `watch`)."""

    def __init__(self, sandbox: Sandbox) -> None:
        self._sbx = sandbox

    def ls(self, path: str = "") -> list[FileEntry]:
        """List files and directories under `/workspace/<path>`."""
        rel = _normalize_workspace_path(path)
        query = f"?{urlencode({'path': rel})}" if rel else ""
        data = self._sbx._http.json_request("GET", f"/workspace/sandboxes/{quote(self._sbx.id, safe='')}/files{query}")
        raw_entries = data.get("entries")
        if not isinstance(raw_entries, list):
            raw_entries = data.get("files") if isinstance(data.get("files"), list) else []
        out: list[FileEntry] = []
        for item in raw_entries:
            if not isinstance(item, dict):
                continue
            name = str(item.get("name") or "")
            entry_path = str(item.get("path") or (posixpath.join(rel, name) if rel else name))
            kind = str(item.get("kind") or item.get("type") or "")
            is_dir = bool(item.get("isDir")) or kind in ("dir", "directory")
            size = int(item.get("size") or item.get("sizeBytes") or 0)
            mtime = item.get("mtimeMs")
            out.append(
                FileEntry(
                    name=name or posixpath.basename(entry_path),
                    path=entry_path,
                    is_dir=is_dir,
                    size=size,
                    mtime_ms=float(mtime) if isinstance(mtime, (int, float)) else None,
                )
            )
        return out

    def read(self, path: str, *, max_bytes: Optional[int] = None, binary: bool = False) -> Union[str, bytes]:
        """Read a workspace file as UTF-8 text (or raw bytes when ``binary=True``)."""
        rel = _normalize_workspace_path(path)
        if not rel:
            raise SandboxError("File path cannot be empty.", code="validation")
        query = f"?{urlencode({'maxBytes': int(max_bytes)})}" if max_bytes is not None else ""
        raw_bytes, hdrs = self._sbx._http.bytes_request(
            "GET",
            f"/workspace/sandboxes/{quote(self._sbx.id, safe='')}/files/{_encode_rel_path(rel)}{query}",
        )
        ctype = hdrs.get("content-type", "").lower()
        decoded: bytes = raw_bytes
        if "json" in ctype or raw_bytes.startswith(b"{"):
            try:
                parsed = json.loads(raw_bytes.decode("utf-8"))
                if isinstance(parsed, dict):
                    file_obj = parsed.get("file") if isinstance(parsed.get("file"), dict) else parsed
                    if isinstance(file_obj.get("contentBase64"), str):
                        decoded = base64.b64decode(file_obj["contentBase64"])
                    elif isinstance(file_obj.get("content"), str):
                        if file_obj.get("encoding") == "base64":
                            decoded = base64.b64decode(file_obj["content"])
                        else:
                            decoded = file_obj["content"].encode("utf-8")
            except ValueError:
                pass
        return decoded if binary else decoded.decode("utf-8", errors="replace")

    def write(self, path: str, content: Union[str, bytes]) -> dict[str, Any]:
        """Write text or bytes to a workspace file via the confined JSON write endpoint."""
        rel = _normalize_workspace_path(path)
        if not rel:
            raise SandboxError("File path cannot be empty.", code="validation")
        if isinstance(content, bytes):
            payload = {"content": base64.b64encode(content).decode("ascii"), "encoding": "base64"}
        elif isinstance(content, str):
            payload = {"content": content, "encoding": "utf8"}
        else:
            raise SandboxError("content must be str or bytes.", code="validation")
        return self._sbx._http.json_request(
            "PUT",
            f"/workspace/sandboxes/{quote(self._sbx.id, safe='')}/files/{_encode_rel_path(rel)}",
            payload=payload,
        )

    def upload(self, remote_path: str, source: Union[bytes, bytearray, str, os.PathLike[str], BinaryIO]) -> dict[str, Any]:
        """Stream-upload raw bytes, a local file path, or a binary stream to `/workspace/<remote_path>`."""
        rel = _normalize_workspace_path(remote_path)
        if not rel:
            raise SandboxError("remote_path cannot be empty.", code="validation")
        if isinstance(source, (bytes, bytearray)):
            data = bytes(source)
        elif isinstance(source, (str, os.PathLike)):
            data = Path(source).read_bytes()
        elif hasattr(source, "read"):
            read_val = source.read()
            data = read_val if isinstance(read_val, bytes) else str(read_val).encode("utf-8")
        else:
            raise SandboxError("Unsupported upload source.", code="validation")
        raw, _ = self._sbx._http.bytes_request(
            "PUT",
            f"/workspace/sandboxes/{quote(self._sbx.id, safe='')}/upload/{_encode_rel_path(rel)}",
            body=data,
            extra_headers={
                "Content-Type": "application/octet-stream",
                "Content-Length": str(len(data)),
                "Accept": "application/json",
            },
        )
        if not raw:
            return {"path": rel, "bytes": len(data)}
        try:
            parsed = json.loads(raw.decode("utf-8"))
            return parsed if isinstance(parsed, dict) else {"path": rel, "bytes": len(data)}
        except ValueError:
            return {"path": rel, "bytes": len(data)}

    def download(self, remote_path: str, dest: Optional[Union[str, os.PathLike[str]]] = None) -> bytes:
        """Stream-download raw bytes from `/workspace/<remote_path>` (optionally saving to ``dest``)."""
        rel = _normalize_workspace_path(remote_path)
        if not rel:
            raise SandboxError("remote_path cannot be empty.", code="validation")
        raw, _ = self._sbx._http.bytes_request(
            "GET",
            f"/workspace/sandboxes/{quote(self._sbx.id, safe='')}/download/{_encode_rel_path(rel)}",
            extra_headers={"Accept": "application/octet-stream"},
        )
        if dest is not None:
            dest_path = Path(dest)
            dest_path.parent.mkdir(parents=True, exist_ok=True)
            dest_path.write_bytes(raw)
        return raw

    def rm(self, path: str, *, recursive: bool = False) -> dict[str, Any]:
        """Delete a file or directory inside `/workspace`."""
        rel = _normalize_workspace_path(path)
        if not rel:
            raise SandboxError("File path cannot be empty.", code="validation")
        query = "?recursive=true" if recursive else ""
        return self._sbx._http.json_request(
            "DELETE",
            f"/workspace/sandboxes/{quote(self._sbx.id, safe='')}/files/{_encode_rel_path(rel)}{query}",
        )

    def edit(self, path: str, old_string: str, new_string: str, *, replace_all: bool = False) -> int:
        """Exact-match string edit inside a sandbox file (LangChain DeepAgents parity)."""
        if not old_string:
            raise SandboxError("old_string must be non-empty.", code="validation")
        current = str(self.read(path))
        count = current.count(old_string)
        if count == 0:
            raise SandboxError(f"Text not found in {path}.", code="validation")
        if count > 1 and not replace_all:
            raise SandboxError(f"Found {count} occurrences in {path}; pass replace_all=True to replace all.", code="validation")
        updated = current.replace(old_string, new_string) if replace_all else current.replace(old_string, new_string, 1)
        self.write(path, updated)
        return count if replace_all else 1

    def upload_files(self, entries: Sequence[tuple[str, Union[bytes, str]]]) -> list[dict[str, Any]]:
        """Batch upload `(remote_path, content)` pairs into the sandbox."""
        results: list[dict[str, Any]] = []
        for remote_path, content in entries:
            try:
                self.write(remote_path, content)
                results.append({"path": remote_path, "error": None})
            except Exception as exc:
                results.append({"path": remote_path, "error": str(exc)})
        return results

    def download_files(self, paths: Sequence[str]) -> list[dict[str, Any]]:
        """Batch download files from the sandbox."""
        results: list[dict[str, Any]] = []
        for remote_path in paths:
            try:
                data = self.download(remote_path)
                results.append({"path": remote_path, "content": data, "error": None})
            except Exception as exc:
                results.append({"path": remote_path, "content": None, "error": str(exc)})
        return results

    def generate_download_url(self, path: str, *, ttl_seconds: int = 300) -> dict[str, Any]:
        """Mint a temporary signed download URL for a file inside the sandbox."""
        rel = _normalize_workspace_path(path)
        raw = self._sbx._http.json_request(
            "POST",
            f"/workspace/sandboxes/{quote(self._sbx.id, safe='')}/files/download-url",
            payload={"path": rel, "ttlSeconds": int(ttl_seconds)},
        )
        return {"url": raw.get("url") or "", "expiresAt": raw.get("expiresAt")}

    def glob(self, pattern: str, base_path: str = "/workspace") -> list[FileEntry]:
        """Glob files matching `pattern` under `base_path`."""
        script = (
            "import json, pathlib, sys; "
            "root = pathlib.Path(sys.argv[1]); "
            "out = [{'path': str(p), 'name': p.name, 'isDir': p.is_dir(), 'sizeBytes': p.lstat().st_size} for p in sorted(root.glob(sys.argv[2]))]; "
            "print(json.dumps(out))"
        )
        res = self._sbx.exec(f"python3 -c {_shq(script)} {_shq(base_path)} {_shq(pattern)}")
        if res.exit_code != 0:
            return []
        try:
            items = json.loads(res.stdout.strip() or "[]")
            return [
                FileEntry(
                    name=str(item.get("name") or ""),
                    path=str(item.get("path") or ""),
                    is_dir=bool(item.get("isDir")),
                    size=int(item.get("sizeBytes") or item.get("size") or 0),
                )
                for item in items
                if isinstance(item, Mapping)
            ]
        except ValueError:
            return []

    def grep(self, pattern: str, *, path: str = "/workspace", glob: str = "*", max_matches: int = 200) -> list[Any]:
        """Regex grep across files inside the sandbox."""
        from .sandbox_extras import GrepMatch
        script = (
            "import fnmatch, json, os, re, sys; "
            "rx = re.compile(sys.argv[1]); root, g, lim = sys.argv[2], sys.argv[3], int(sys.argv[4]); out = []; "
            "for dp, _, fs in os.walk(root):\n"
            "  for fn in sorted(fs):\n"
            "    if g and not fnmatch.fnmatch(fn, g): continue\n"
            "    fp = os.path.join(dp, fn)\n"
            "    try:\n"
            "      with open(fp, 'r', encoding='utf-8', errors='ignore') as fh:\n"
            "        for i, l in enumerate(fh, 1):\n"
            "          if rx.search(l):\n"
            "            out.append({'path': fp, 'line': i, 'text': l.rstrip('\\r\\n')})\n"
            "            if len(out) >= lim: print(json.dumps(out)); sys.exit(0)\n"
            "    except OSError: pass\n"
            "print(json.dumps(out))"
        )
        res = self._sbx.exec(f"python3 -c {_shq(script)} {_shq(pattern)} {_shq(path)} {_shq(glob)} {_shq(str(int(max_matches)))}")
        if res.exit_code != 0:
            return []
        try:
            items = json.loads(res.stdout.strip() or "[]")
            return [
                GrepMatch(path=str(m["path"]), line=int(m["line"]), text=str(m["text"]))
                for m in items
                if isinstance(m, Mapping) and "path" in m
            ]
        except ValueError:
            return []

    def diff(self, path_a: Optional[str] = None, path_b: Optional[str] = None) -> str:
        """Return unified diff between two files or git working tree."""
        if path_a is not None and path_b is not None:
            cmd = f"diff -u -- {_shq(path_a)} {_shq(path_b)}"
        elif path_a is not None:
            cmd = f"git diff -- {_shq(path_a)}"
        else:
            cmd = "git diff"
        return self._sbx.exec(cmd).stdout

    def patch(self, unified_diff: str, *, cwd: str = "/workspace") -> dict[str, Any]:
        """Apply a unified diff patch inside the sandbox."""
        b64 = base64.b64encode(unified_diff.encode("utf-8")).decode("ascii")
        res = self._sbx.exec(f"printf '%s' {_shq(b64)} | base64 -d | (git apply - 2>&1 || patch -p1 2>&1)", cwd=cwd)
        return {"ok": res.exit_code == 0, "output": res.stdout + res.stderr}

    def _snapshot_tree(self, root: str, recursive: bool) -> dict[str, FileEntry]:
        found: dict[str, FileEntry] = {}
        queue = [root]
        seen_dirs: set[str] = set()
        while queue:
            cur = queue.pop(0)
            if cur in seen_dirs:
                continue
            seen_dirs.add(cur)
            for entry in self.ls(cur):
                found[entry.path] = entry
                if recursive and entry.is_dir:
                    queue.append(entry.path)
        return found

    def watch(
        self,
        path: str = "",
        *,
        recursive: bool = True,
        poll_interval: float = 0.25,
        timeout: Optional[float] = None,
        stop_event: Optional[threading.Event] = None,
    ) -> Iterator[FileWatchEvent]:
        """Stream filesystem change events (`create`, `modify`, `delete`, `rename`).

        Attempts native SSE/NDJSON `/files/watch` when exposed by the server, and
        transparently falls back to recursive `files.ls` diff polling otherwise.
        """
        rel = _normalize_workspace_path(path)
        params: dict[str, str] = {"recursive": "true" if recursive else "false"}
        if rel:
            params["path"] = rel
        watch_url = f"/workspace/sandboxes/{quote(self._sbx.id, safe='')}/files/watch?{urlencode(params)}"
        try:
            resp = self._sbx._http.open_raw(
                "GET",
                watch_url,
                extra_headers={"Accept": "text/event-stream, application/x-ndjson"},
                timeout=timeout if timeout is not None else self._sbx._http.timeout,
            )
        except SandboxError as err:
            if err.status not in (404, 405, 501):
                raise
            resp = None

        if resp is not None:
            with resp:
                ctype = (resp.headers.get("Content-Type") or "").lower()
                seq = 0
                if "text/event-stream" in ctype:
                    for ev_name, raw_data in _iter_sse_events(resp):
                        if stop_event is not None and stop_event.is_set():
                            return
                        if ev_name in ("ready", "heartbeat"):
                            continue
                        try:
                            obj = json.loads(raw_data)
                        except ValueError:
                            continue
                        if not isinstance(obj, dict):
                            continue
                        ev_type = str(obj.get("type") or ev_name)
                        if ev_type not in ("create", "modify", "delete", "rename"):
                            continue
                        seq = int(obj.get("seq") or (seq + 1))
                        yield FileWatchEvent(
                            type=ev_type,  # type: ignore[arg-type]
                            path=str(obj.get("path") or ""),
                            is_dir=bool(obj.get("isDir")),
                            size=int(obj.get("size") or 0),
                            mtime_ms=float(obj["mtimeMs"]) if isinstance(obj.get("mtimeMs"), (int, float)) else None,
                            seq=seq,
                            previous_path=obj.get("previousPath") if isinstance(obj.get("previousPath"), str) else None,
                        )
                else:
                    while True:
                        if stop_event is not None and stop_event.is_set():
                            return
                        raw_line = resp.readline()
                        if not raw_line:
                            break
                        text = raw_line.decode("utf-8", errors="replace").strip()
                        if not text:
                            continue
                        try:
                            obj = json.loads(text)
                        except ValueError:
                            continue
                        if not isinstance(obj, dict):
                            continue
                        ev_type = str(obj.get("type") or "")
                        if ev_type not in ("create", "modify", "delete", "rename"):
                            continue
                        seq = int(obj.get("seq") or (seq + 1))
                        yield FileWatchEvent(
                            type=ev_type,  # type: ignore[arg-type]
                            path=str(obj.get("path") or ""),
                            is_dir=bool(obj.get("isDir")),
                            size=int(obj.get("size") or 0),
                            mtime_ms=float(obj["mtimeMs"]) if isinstance(obj.get("mtimeMs"), (int, float)) else None,
                            seq=seq,
                            previous_path=obj.get("previousPath") if isinstance(obj.get("previousPath"), str) else None,
                        )
                return

        # Graceful polling fallback against standard `/workspace/sandboxes/{id}/files`.
        deadline = None if timeout is None else (time.monotonic() + float(timeout))
        prev = self._snapshot_tree(rel, recursive)
        seq = 0
        while True:
            if stop_event is not None and stop_event.is_set():
                return
            if deadline is not None and time.monotonic() >= deadline:
                return
            time.sleep(max(0.02, float(poll_interval)))
            if stop_event is not None and stop_event.is_set():
                return
            curr = self._snapshot_tree(rel, recursive)
            for p, entry in sorted(curr.items()):
                old = prev.get(p)
                if old is None:
                    seq += 1
                    yield FileWatchEvent(type="create", path=p, is_dir=entry.is_dir, size=entry.size, mtime_ms=entry.mtime_ms, seq=seq)
                elif (entry.size != old.size) or (entry.mtime_ms is not None and old.mtime_ms is not None and entry.mtime_ms != old.mtime_ms):
                    seq += 1
                    yield FileWatchEvent(type="modify", path=p, is_dir=entry.is_dir, size=entry.size, mtime_ms=entry.mtime_ms, seq=seq)
            for p, old in sorted(prev.items()):
                if p not in curr:
                    seq += 1
                    yield FileWatchEvent(type="delete", path=p, is_dir=old.is_dir, size=old.size, mtime_ms=old.mtime_ms, seq=seq)
            prev = curr


class Sandbox:
    """Synchronous ergonomic handle for an Omega Managed Sandbox.

    Supports deterministic cleanup via context manager:
        with Sandbox.create(base_url=..., token=..., workspace_id=..., org_id=...) as sbx:
            res = sbx.exec("python3 -c 'print(40 + 2)'")
            print(res.stdout)
    """

    def __init__(
        self,
        sandbox_id: str,
        http: _SandboxHttp,
        *,
        info: Optional[SandboxInfo] = None,
        auto_stop: bool = False,
    ) -> None:
        from .sandbox_extras import (
            SandboxAuthProxy,
            SandboxCodeInterpreter,
            SandboxGit,
            SandboxPorts,
            SandboxProcesses,
        )
        self.id = sandbox_id
        self._http = http
        self._info = info
        self._auto_stop = auto_stop
        self._stopped = False
        self.files = SandboxFiles(self)
        self.code = SandboxCodeInterpreter(self)
        self.processes = SandboxProcesses(self)
        self.ports_api = SandboxPorts(self)
        self.auth_proxy = SandboxAuthProxy(self)
        self.git = SandboxGit(self)

    def to_langchain_backend(self) -> Any:
        """Wrap this sandbox as a LangChain DeepAgents `SandboxBackendProtocol` backend."""
        from .sandbox_extras import OmegaLangChainSandbox
        return OmegaLangChainSandbox(self)

    def __enter__(self) -> Sandbox:
        return self

    def __exit__(self, _exc_type: Any, _exc: Any, _tb: Any) -> None:
        if self._auto_stop and not self._stopped:
            try:
                self.stop()
            except SandboxError as err:
                if err.status != 404:
                    raise

    @classmethod
    def create(
        cls,
        *,
        base_url: Optional[str] = None,
        token: Optional[str] = None,
        api_key: Optional[str] = None,
        fi_api_key: Optional[str] = None,
        fi_secret_key: Optional[str] = None,
        workspace_id: Optional[str] = None,
        org_id: Optional[str] = None,
        headers: Optional[Mapping[str, str]] = None,
        name: Optional[str] = None,
        template: Optional[str] = None,
        size: Optional[Literal["small", "medium", "large", "xl"]] = None,
        cpu: Optional[float] = None,
        memory_mb: Optional[int] = None,
        gpu: Optional[Literal["T4", "L4", "A10G", "L40S", "A100", "H100"]] = None,
        image: Optional[Union[str, SandboxImage, BuiltSandboxImage]] = None,
        network: Literal["none", "egress", "full"] = "none",
        allow_hosts: Optional[Sequence[str]] = None,
        auth_proxy: Optional[Sequence[Any]] = None,
        secrets: Optional[Sequence[str]] = None,
        warm_pool: Optional[bool] = None,
        thread_id: Optional[str] = None,
        agent_id: Optional[str] = None,
        idle_ttl_seconds: Optional[int] = None,
        hard_ttl_seconds: Optional[int] = None,
        env: Optional[Mapping[str, str]] = None,
        metadata: Optional[Mapping[str, str]] = None,
        volumes: Optional[Sequence[Union[VolumeMount, Mapping[str, Any]]]] = None,
        service_http_ports: Optional[Sequence[int]] = None,
        auto_stop: bool = True,
        timeout: float = 120.0,
    ) -> Sandbox:
        """Create a new Omega Sandbox and return a connected handle."""
        http = _SandboxHttp(
            base_url=base_url,
            token=token,
            api_key=api_key,
            fi_api_key=fi_api_key,
            fi_secret_key=fi_secret_key,
            workspace_id=workspace_id,
            org_id=org_id,
            headers=headers,
            timeout=timeout,
        )
        body: dict[str, Any] = {"network": network}
        if name is not None:
            body["name"] = name
        if template is not None:
            body["template"] = template
        if size is not None:
            body["size"] = size
        if cpu is not None:
            body["cpu"] = float(cpu)
        if memory_mb is not None:
            body["memoryMb"] = int(memory_mb)
        if gpu is not None:
            body["gpu"] = gpu
        if allow_hosts is not None:
            body["allowHosts"] = [str(h) for h in allow_hosts]
        if auth_proxy is not None:
            body["authProxy"] = [r.to_wire() if hasattr(r, "to_wire") else dict(r) for r in auth_proxy]
        if secrets is not None:
            body["secrets"] = [str(s) for s in secrets]
        if warm_pool is not None:
            body["warmPool"] = bool(warm_pool)
        if thread_id is not None:
            body["threadId"] = str(thread_id)
        if agent_id is not None:
            body["agentId"] = str(agent_id)
        meta: dict[str, str] = dict(metadata) if metadata else {}
        if isinstance(image, SandboxImage):
            built = image.build()
            body["image"] = built.base_image
            meta.setdefault("image_digest", built.content_digest)
        elif isinstance(image, BuiltSandboxImage):
            body["image"] = image.base_image
            meta.setdefault("image_digest", image.content_digest)
        elif isinstance(image, str):
            body["image"] = image
        if idle_ttl_seconds is not None:
            body["idleTtlSeconds"] = int(idle_ttl_seconds)
        if hard_ttl_seconds is not None:
            body["hardTtlSeconds"] = int(hard_ttl_seconds)
        if env:
            body["envs"] = {str(k): str(v) for k, v in env.items()}
        if meta:
            body["metadata"] = meta
        if service_http_ports is not None:
            body["serviceHttpPorts"] = [int(p) for p in service_http_ports]
        if volumes is not None:
            body["volumes"] = [
                v.to_wire() if isinstance(v, VolumeMount) else dict(v)
                for v in volumes
            ]
        raw = http.json_request("POST", "/workspace/sandboxes", payload=body, timeout=timeout)
        info = _parse_sandbox_info(raw)
        return cls(info.id, http, info=info, auto_stop=auto_stop)

    @classmethod
    def connect(
        cls,
        sandbox_id: str,
        *,
        base_url: Optional[str] = None,
        token: Optional[str] = None,
        api_key: Optional[str] = None,
        fi_api_key: Optional[str] = None,
        fi_secret_key: Optional[str] = None,
        workspace_id: Optional[str] = None,
        org_id: Optional[str] = None,
        headers: Optional[Mapping[str, str]] = None,
        auto_stop: bool = False,
        timeout: float = 60.0,
    ) -> Sandbox:
        """Attach to an existing sandbox by ID (`GET /workspace/sandboxes/{id}`)."""
        http = _SandboxHttp(
            base_url=base_url,
            token=token,
            api_key=api_key,
            fi_api_key=fi_api_key,
            fi_secret_key=fi_secret_key,
            workspace_id=workspace_id,
            org_id=org_id,
            headers=headers,
            timeout=timeout,
        )
        raw = http.json_request("GET", f"/workspace/sandboxes/{quote(sandbox_id, safe='')}")
        info = _parse_sandbox_info(raw)
        return cls(info.id, http, info=info, auto_stop=auto_stop)

    @classmethod
    def list(
        cls,
        *,
        base_url: Optional[str] = None,
        token: Optional[str] = None,
        api_key: Optional[str] = None,
        fi_api_key: Optional[str] = None,
        fi_secret_key: Optional[str] = None,
        workspace_id: Optional[str] = None,
        org_id: Optional[str] = None,
        headers: Optional[Mapping[str, str]] = None,
        timeout: float = 60.0,
        metadata: Optional[Mapping[str, str]] = None,
    ) -> list[SandboxInfo]:
        """List sandboxes in the scoped workspace.

        ``metadata`` keeps only sandboxes whose labels contain every given
        ``key: value`` pair. The server filters with ``?metadata=key=value``;
        the result is checked here too, so a server that ignores the filter
        never widens the list.
        """
        wanted = {str(k): str(v) for k, v in (metadata or {}).items()}
        for key in wanted:
            if not key:
                raise ValueError("metadata keys must be non-empty")
        http = _SandboxHttp(
            base_url=base_url,
            token=token,
            api_key=api_key,
            fi_api_key=fi_api_key,
            fi_secret_key=fi_secret_key,
            workspace_id=workspace_id,
            org_id=org_id,
            headers=headers,
            timeout=timeout,
        )
        query = urlencode([("metadata", f"{k}={v}") for k, v in wanted.items()])
        raw = http.json_request("GET", "/workspace/sandboxes" + (f"?{query}" if query else ""))
        items = raw.get("sandboxes")
        if not isinstance(items, list):
            return []
        infos = [_parse_sandbox_info(item) for item in items]
        return [
            info for info in infos if all(info.metadata.get(k) == v for k, v in wanted.items())
        ]

    @classmethod
    def volume_create(
        cls,
        name: str,
        capacity_bytes: int,
        *,
        base_url: Optional[str] = None,
        token: Optional[str] = None,
        api_key: Optional[str] = None,
        fi_api_key: Optional[str] = None,
        fi_secret_key: Optional[str] = None,
        workspace_id: Optional[str] = None,
        org_id: Optional[str] = None,
        headers: Optional[Mapping[str, str]] = None,
        timeout: float = 60.0,
    ) -> VolumeInfo:
        """Create a persistent shared volume in the scoped workspace.

        Not served by released Omega deployments; raises ``SandboxError`` with
        ``code="volumes_unavailable"`` when the deployment has no volume backend.
        """
        http = _SandboxHttp(
            base_url=base_url,
            token=token,
            api_key=api_key,
            fi_api_key=fi_api_key,
            fi_secret_key=fi_secret_key,
            workspace_id=workspace_id,
            org_id=org_id,
            headers=headers,
            timeout=timeout,
        )
        raw = _volume_json_request(
            http,
            "POST",
            "/workspace/sandboxes/volumes",
            payload={"name": name, "capacityBytes": int(capacity_bytes)},
            collection_route=True,
        )
        return _parse_volume_info(raw)

    @classmethod
    def volume_list(
        cls,
        *,
        base_url: Optional[str] = None,
        token: Optional[str] = None,
        api_key: Optional[str] = None,
        fi_api_key: Optional[str] = None,
        fi_secret_key: Optional[str] = None,
        workspace_id: Optional[str] = None,
        org_id: Optional[str] = None,
        headers: Optional[Mapping[str, str]] = None,
        timeout: float = 60.0,
    ) -> list[VolumeInfo]:
        """List persistent shared volumes in the scoped workspace.

        Not served by released Omega deployments; raises ``SandboxError`` with
        ``code="volumes_unavailable"`` when the deployment has no volume backend.
        """
        http = _SandboxHttp(
            base_url=base_url,
            token=token,
            api_key=api_key,
            fi_api_key=fi_api_key,
            fi_secret_key=fi_secret_key,
            workspace_id=workspace_id,
            org_id=org_id,
            headers=headers,
            timeout=timeout,
        )
        raw = _volume_json_request(http, "GET", "/workspace/sandboxes/volumes", collection_route=True)
        items = raw.get("volumes")
        return [_parse_volume_info(item) for item in items] if isinstance(items, list) else []

    @classmethod
    def volume_get(
        cls,
        volume_id: str,
        *,
        base_url: Optional[str] = None,
        token: Optional[str] = None,
        api_key: Optional[str] = None,
        fi_api_key: Optional[str] = None,
        fi_secret_key: Optional[str] = None,
        workspace_id: Optional[str] = None,
        org_id: Optional[str] = None,
        headers: Optional[Mapping[str, str]] = None,
        timeout: float = 60.0,
    ) -> VolumeInfo:
        """Fetch one persistent shared volume by ID.

        Not served by released Omega deployments; raises ``SandboxError`` with
        ``code="volumes_unavailable"`` when the deployment has no volume backend.
        """
        http = _SandboxHttp(
            base_url=base_url,
            token=token,
            api_key=api_key,
            fi_api_key=fi_api_key,
            fi_secret_key=fi_secret_key,
            workspace_id=workspace_id,
            org_id=org_id,
            headers=headers,
            timeout=timeout,
        )
        raw = _volume_json_request(
            http, "GET", f"/workspace/sandboxes/volumes/{quote(volume_id, safe='')}", collection_route=False
        )
        return _parse_volume_info(raw)

    @classmethod
    def volume_delete(
        cls,
        volume_id: str,
        *,
        base_url: Optional[str] = None,
        token: Optional[str] = None,
        api_key: Optional[str] = None,
        fi_api_key: Optional[str] = None,
        fi_secret_key: Optional[str] = None,
        workspace_id: Optional[str] = None,
        org_id: Optional[str] = None,
        headers: Optional[Mapping[str, str]] = None,
        timeout: float = 60.0,
    ) -> bool:
        """Delete a persistent shared volume by ID.

        Not served by released Omega deployments; raises ``SandboxError`` with
        ``code="volumes_unavailable"`` when the deployment has no volume backend.
        """
        http = _SandboxHttp(
            base_url=base_url,
            token=token,
            api_key=api_key,
            fi_api_key=fi_api_key,
            fi_secret_key=fi_secret_key,
            workspace_id=workspace_id,
            org_id=org_id,
            headers=headers,
            timeout=timeout,
        )
        raw = _volume_json_request(
            http, "DELETE", f"/workspace/sandboxes/volumes/{quote(volume_id, safe='')}", collection_route=False
        )
        return bool(raw.get("deleted", True))

    def info(self) -> SandboxInfo:
        """Fetch the latest sandbox metadata and isolation facts."""
        raw = self._http.json_request("GET", f"/workspace/sandboxes/{quote(self.id, safe='')}")
        self._info = _parse_sandbox_info(raw)
        return self._info

    def exec_stream(
        self,
        command: str,
        *,
        args: Optional[Sequence[str]] = None,
        cwd: Optional[str] = None,
        env: Optional[Mapping[str, str]] = None,
        stdin: Optional[str] = None,
        timeout_seconds: int = 60,
        sensitive_values: Optional[Sequence[str]] = None,
    ) -> Iterator[ExecStreamEvent]:
        """Run a command inside the sandbox and yield live SSE output/exit events."""
        cmdline, workdir = _build_command(command, args, cwd)
        payload: dict[str, Any] = {
            "command": cmdline,
            "timeoutSeconds": max(1, min(3600, int(timeout_seconds))),
        }
        if workdir is not None:
            payload["cwd"] = workdir
        if env:
            payload["env"] = {str(k): str(v) for k, v in env.items()}
        if stdin is not None:
            payload["stdin"] = stdin

        out_redactor = _StreamingSecretRedactor(sensitive_values or ())
        err_redactor = _StreamingSecretRedactor(sensitive_values or ())
        req_body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        resp = self._http.open_raw(
            "POST",
            f"/workspace/sandboxes/{quote(self.id, safe='')}/exec",
            body=req_body,
            extra_headers={
                "Content-Type": "application/json",
                "Accept": "text/event-stream, application/json",
            },
            timeout=max(10.0, float(timeout_seconds) + 20.0),
        )
        with resp:
            ctype = (resp.headers.get("Content-Type") or "").lower()
            if "text/event-stream" not in ctype:
                raw_json = json.loads(resp.read().decode("utf-8"))
                exec_obj = raw_json.get("exec") if isinstance(raw_json.get("exec"), dict) else raw_json
                exec_id = exec_obj.get("execId") or exec_obj.get("id")
                stdout = out_redactor.push(str(exec_obj.get("stdout") or "")) + out_redactor.flush()
                stderr = err_redactor.push(str(exec_obj.get("stderr") or "")) + err_redactor.flush()
                if stdout:
                    yield ExecStreamEvent(event="stdout", stream="stdout", data=stdout, exec_id=exec_id)
                if stderr:
                    yield ExecStreamEvent(event="stderr", stream="stderr", data=stderr, exec_id=exec_id)
                yield ExecStreamEvent(
                    event="exit",
                    exit_code=int(exec_obj.get("exitCode") or 0),
                    timed_out=bool(exec_obj.get("timedOut", False)),
                    exec_id=exec_id,
                )
                return

            exec_id: Optional[str] = None
            for ev_name, raw_data in _iter_sse_events(resp):
                parsed: Optional[dict[str, Any]] = None
                try:
                    val = json.loads(raw_data)
                    if isinstance(val, dict):
                        parsed = val
                except ValueError:
                    parsed = None
                if ev_name == "started" and parsed is not None:
                    eid = parsed.get("execId") or parsed.get("id")
                    if isinstance(eid, str):
                        exec_id = eid
                    yield ExecStreamEvent(event="started", exec_id=exec_id)
                elif ev_name in ("stdout", "stderr"):
                    raw_chunk = (
                        str(parsed.get("data"))
                        if parsed is not None and isinstance(parsed.get("data"), str)
                        else str(parsed.get("chunk"))
                        if parsed is not None and isinstance(parsed.get("chunk"), str)
                        else raw_data
                    )
                    clean = out_redactor.push(raw_chunk) if ev_name == "stdout" else err_redactor.push(raw_chunk)
                    if clean:
                        yield ExecStreamEvent(event=ev_name, stream=ev_name, data=clean, exec_id=exec_id)  # type: ignore[arg-type]
                elif ev_name == "output" and parsed is not None:
                    stream_name: Literal["stdout", "stderr"] = "stderr" if parsed.get("stream") == "stderr" else "stdout"
                    raw_chunk = str(parsed.get("data") or parsed.get("chunk") or "")
                    clean = out_redactor.push(raw_chunk) if stream_name == "stdout" else err_redactor.push(raw_chunk)
                    if clean:
                        yield ExecStreamEvent(event="output", stream=stream_name, data=clean, exec_id=exec_id)
                elif ev_name == "exit":
                    out_tail = out_redactor.flush()
                    if out_tail:
                        yield ExecStreamEvent(event="stdout", stream="stdout", data=out_tail, exec_id=exec_id)
                    err_tail = err_redactor.flush()
                    if err_tail:
                        yield ExecStreamEvent(event="stderr", stream="stderr", data=err_tail, exec_id=exec_id)
                    code = int(parsed.get("exitCode") or 0) if parsed is not None else 0
                    timed_out = bool(parsed.get("timedOut", False)) if parsed is not None else False
                    yield ExecStreamEvent(event="exit", exit_code=code, timed_out=timed_out, exec_id=exec_id)
            # Flush any residual carried bytes if stream ended without explicit exit frame.
            out_tail = out_redactor.flush()
            if out_tail:
                yield ExecStreamEvent(event="stdout", stream="stdout", data=out_tail, exec_id=exec_id)
            err_tail = err_redactor.flush()
            if err_tail:
                yield ExecStreamEvent(event="stderr", stream="stderr", data=err_tail, exec_id=exec_id)

    def exec(
        self,
        command: str,
        *,
        args: Optional[Sequence[str]] = None,
        cwd: Optional[str] = None,
        env: Optional[Mapping[str, str]] = None,
        stdin: Optional[str] = None,
        timeout_seconds: int = 60,
        sensitive_values: Optional[Sequence[str]] = None,
    ) -> ExecResult:
        """Run a command inside the sandbox and return collected stdout, stderr, and exit code."""
        stdout_parts: list[str] = []
        stderr_parts: list[str] = []
        combined_parts: list[str] = []
        exit_code = 0
        timed_out = False
        exec_id: Optional[str] = None
        for ev in self.exec_stream(
            command,
            args=args,
            cwd=cwd,
            env=env,
            stdin=stdin,
            timeout_seconds=timeout_seconds,
            sensitive_values=sensitive_values,
        ):
            if ev.exec_id and exec_id is None:
                exec_id = ev.exec_id
            if ev.stream == "stdout" and ev.data:
                stdout_parts.append(ev.data)
                combined_parts.append(ev.data)
            elif ev.stream == "stderr" and ev.data:
                stderr_parts.append(ev.data)
                combined_parts.append(ev.data)
            elif ev.event == "exit":
                if ev.exit_code is not None:
                    exit_code = ev.exit_code
                timed_out = ev.timed_out
        stdout = "".join(stdout_parts)
        stderr = "".join(stderr_parts)
        output = "".join(combined_parts)
        redacted_count = output.count(_REDACTION_MARKER) if sensitive_values else 0
        return ExecResult(
            exit_code=exit_code,
            stdout=stdout,
            stderr=stderr,
            output=output,
            timed_out=timed_out,
            exec_id=exec_id,
            redacted_count=redacted_count,
        )

    def pause(self) -> SandboxInfo:
        """Pause the sandbox (`POST /workspace/sandboxes/{id}/pause`)."""
        raw = self._http.json_request("POST", f"/workspace/sandboxes/{quote(self.id, safe='')}/pause", payload={})
        if "sandbox" in raw or "id" in raw:
            self._info = _parse_sandbox_info(raw)
            return self._info
        return self.info()

    def resume(self) -> SandboxInfo:
        """Resume a paused or hibernated sandbox (`POST /workspace/sandboxes/{id}/resume`)."""
        raw = self._http.json_request("POST", f"/workspace/sandboxes/{quote(self.id, safe='')}/resume", payload={})
        if "sandbox" in raw or "id" in raw:
            self._info = _parse_sandbox_info(raw)
            return self._info
        return self.info()

    def hibernate(self) -> SandboxInfo:
        """Hibernate the sandbox (`POST /workspace/sandboxes/{id}/hibernate`)."""
        raw = self._http.json_request("POST", f"/workspace/sandboxes/{quote(self.id, safe='')}/hibernate", payload={})
        if "sandbox" in raw or "id" in raw:
            self._info = _parse_sandbox_info(raw)
            return self._info
        return self.info()

    def snapshot_create(self, name: Optional[str] = None) -> SnapshotInfo:
        """Create a workspace snapshot (`POST /workspace/sandboxes/{id}/snapshots`)."""
        payload = {"name": name} if name is not None else {}
        raw = self._http.json_request("POST", f"/workspace/sandboxes/{quote(self.id, safe='')}/snapshots", payload=payload)
        return _parse_snapshot_info(self.id, raw)

    def snapshot_list(self) -> list[SnapshotInfo]:
        """List snapshots of this sandbox (`GET /workspace/sandboxes/{id}/snapshots`)."""
        raw = self._http.json_request("GET", f"/workspace/sandboxes/{quote(self.id, safe='')}/snapshots")
        items = raw.get("snapshots")
        return [_parse_snapshot_info(self.id, item) for item in items] if isinstance(items, list) else []

    def snapshot_restore(
        self,
        snapshot_id: str,
        *,
        name: Optional[str] = None,
        count: Optional[int] = None,
        volumes: Optional[Sequence[Union[VolumeMount, Mapping[str, Any]]]] = None,
        auto_stop: bool = False,
    ) -> Union[Sandbox, list[Sandbox]]:
        """Restore a snapshot into one (or ``count``) new sandbox handles."""
        payload: dict[str, Any] = {}
        if name is not None:
            payload["name"] = name
        if count is not None and int(count) > 1:
            payload["count"] = int(count)
        if volumes is not None:
            payload["volumes"] = [
                v.to_wire() if isinstance(v, VolumeMount) else dict(v)
                for v in volumes
            ]
        raw = self._http.json_request(
            "POST",
            f"/workspace/sandboxes/{quote(self.id, safe='')}/snapshots/{quote(snapshot_id, safe='')}/restore",
            payload=payload,
        )
        if isinstance(raw.get("copies"), list) and count is not None and int(count) > 1:
            handles: list[Sandbox] = []
            for entry in raw["copies"]:
                if isinstance(entry, dict) and isinstance(entry.get("sandbox"), dict):
                    info = _parse_sandbox_info(entry)
                    handles.append(Sandbox(info.id, self._http, info=info, auto_stop=auto_stop))
            return handles
        info = _parse_sandbox_info(raw)
        return Sandbox(info.id, self._http, info=info, auto_stop=auto_stop)

    def snapshot_delete(self, snapshot_id: str) -> bool:
        """Delete a snapshot (`DELETE /workspace/sandboxes/{id}/snapshots/{snapshotId}`)."""
        raw = self._http.json_request(
            "DELETE",
            f"/workspace/sandboxes/{quote(self.id, safe='')}/snapshots/{quote(snapshot_id, safe='')}",
        )
        return bool(raw.get("deleted", True))

    def fork(self, *, count: int = 1, auto_stop: bool = False) -> Union[Sandbox, list[Sandbox]]:
        """Fork this sandbox (`POST /workspace/sandboxes/{id}/fork`, strictly `{}` per Omega EE)."""
        total = max(1, int(count))
        forked: list[Sandbox] = []
        for _ in range(total):
            raw = self._http.json_request("POST", f"/workspace/sandboxes/{quote(self.id, safe='')}/fork", payload={})
            if isinstance(raw.get("copies"), list):
                for entry in raw["copies"]:
                    info = _parse_sandbox_info(entry)
                    forked.append(Sandbox(info.id, self._http, info=info, auto_stop=auto_stop))
            else:
                info = _parse_sandbox_info(raw)
                forked.append(Sandbox(info.id, self._http, info=info, auto_stop=auto_stop))
        return forked[0] if total == 1 and len(forked) == 1 else forked

    def ports(self) -> list[PortInfo]:
        """List running/declared service ports (`GET /workspace/sandboxes/{id}/services`)."""
        raw = self._http.json_request("GET", f"/workspace/sandboxes/{quote(self.id, safe='')}/services")
        services = raw.get("services")
        if not isinstance(services, list):
            return []
        out: list[PortInfo] = []
        for item in services:
            if not isinstance(item, dict):
                continue
            port = item.get("port")
            if not isinstance(port, int):
                continue
            out.append(
                PortInfo(
                    port=port,
                    service_id=item.get("id") or item.get("serviceId"),
                    name=item.get("name") if isinstance(item.get("name"), str) else None,
                    state=item.get("state") if isinstance(item.get("state"), str) else None,
                    url=item.get("url") if isinstance(item.get("url"), str) else None,
                    raw=dict(item),
                )
            )
        return out

    def preview_url(self, port_or_service_id: Union[int, str]) -> dict[str, Any]:
        """Mint a subdomain-isolated preview URL token for a service or port."""
        target = str(port_or_service_id)
        if isinstance(port_or_service_id, int):
            try:
                for p in self.ports():
                    if p.port == port_or_service_id and p.service_id:
                        target = p.service_id
                        break
            except SandboxError:
                pass
        return self._http.json_request(
            "POST",
            f"/workspace/sandboxes/{quote(self.id, safe='')}/services/{quote(target, safe='')}/preview-token",
            payload={},
        )

    def metrics(self) -> SandboxMetrics:
        """Read host-measured CPU, memory, and disk metrics (`GET /workspace/sandboxes/{id}/metrics`)."""
        raw = self._http.json_request("GET", f"/workspace/sandboxes/{quote(self.id, safe='')}/metrics")
        m = raw.get("metrics") if isinstance(raw.get("metrics"), dict) else raw
        cpu = m.get("cpu") if isinstance(m.get("cpu"), dict) else {}
        mem = m.get("memory") if isinstance(m.get("memory"), dict) else {}
        disk = m.get("disk") if isinstance(m.get("disk"), dict) else {}
        cpu_pct = cpu.get("usedPercent", m.get("cpuPercent"))
        mem_used = mem.get("usedBytes", m.get("memoryUsedBytes"))
        mem_lim = mem.get("limitBytes", m.get("memoryLimitBytes"))
        disk_used = disk.get("usedBytes", m.get("diskUsedBytes"))
        disk_lim = disk.get("limitBytes", m.get("diskLimitBytes"))
        return SandboxMetrics(
            sandbox_id=self.id,
            cpu_percent=float(cpu_pct) if isinstance(cpu_pct, (int, float)) else None,
            memory_used_bytes=int(mem_used) if isinstance(mem_used, (int, float)) else None,
            memory_limit_bytes=int(mem_lim) if isinstance(mem_lim, (int, float)) else None,
            disk_used_bytes=int(disk_used) if isinstance(disk_used, (int, float)) else None,
            disk_limit_bytes=int(disk_lim) if isinstance(disk_lim, (int, float)) else None,
            sampled_at=m.get("sampledAt") if isinstance(m.get("sampledAt"), str) else None,
            raw=dict(m),
        )

    def logs(self, *, service_id: Optional[str] = None, limit: Optional[int] = None) -> list[SandboxLogEntry]:
        """Read sandbox activity audit log (or a specific service's logs)."""
        if service_id is not None:
            raw = self._http.json_request(
                "GET",
                f"/workspace/sandboxes/{quote(self.id, safe='')}/services/{quote(service_id, safe='')}/logs",
            )
            lines = raw.get("logs")
            if isinstance(lines, str):
                entries = [SandboxLogEntry(action="service.log", message=line, raw={"line": line}) for line in lines.splitlines()]
            elif isinstance(lines, list):
                entries = [
                    SandboxLogEntry(
                        action="service.log",
                        at=item.get("at") if isinstance(item, dict) else None,
                        message=item.get("line", item.get("message")) if isinstance(item, dict) else str(item),
                        raw=dict(item) if isinstance(item, dict) else {"line": str(item)},
                    )
                    for item in lines
                ]
            else:
                entries = []
            return entries[:limit] if limit is not None else entries

        raw = self._http.json_request("GET", f"/workspace/sandboxes/{quote(self.id, safe='')}/activity")
        items = raw.get("activity")
        if not isinstance(items, list):
            return []
        entries = []
        for item in items:
            if not isinstance(item, dict):
                continue
            entries.append(
                SandboxLogEntry(
                    action=str(item.get("action") or item.get("type") or "activity"),
                    at=item.get("at") or item.get("timestamp"),
                    actor=item.get("actor") or item.get("accountId"),
                    message=item.get("summary") or item.get("message") or item.get("command"),
                    raw=dict(item),
                )
            )
        return entries[:limit] if limit is not None else entries

    def isolation_statement(self) -> str:
        """Return the server-verified isolation statement for this sandbox."""
        info = self.info()
        return info.isolation_statement or ""

    def resize(
        self,
        *,
        cpu: Optional[Union[int, float]] = None,
        memory_mb: Optional[int] = None,
        gpu: Optional[str] = None,
        detach_gpu: bool = False,
    ) -> dict[str, Any]:
        """Vertically upscale or downscale CPU, memory, or GPU tier while preserving filesystem & volume state."""
        payload: dict[str, Any] = {}
        if cpu is not None:
            payload["cpu"] = cpu
        if memory_mb is not None:
            payload["memoryMb"] = int(memory_mb)
        if detach_gpu or (isinstance(gpu, str) and gpu.strip().lower() == "none"):
            payload["gpu"] = None
        elif gpu is not None:
            payload["gpu"] = gpu
        if not payload:
            raise SandboxError("resize requires at least one of cpu, memory_mb, gpu, or detach_gpu.", code="validation")
        raw = self._http.json_request("POST", f"/workspace/sandboxes/{quote(self.id, safe='')}/resize", payload=payload)
        result = raw.get("resize")
        return dict(result) if isinstance(result, dict) else dict(raw)

    def stop(self) -> bool:
        """Destroy the sandbox (`DELETE /workspace/sandboxes/{id}`). Idempotent on 404."""
        self._stopped = True
        try:
            self._http.json_request("DELETE", f"/workspace/sandboxes/{quote(self.id, safe='')}")
            return True
        except SandboxError as err:
            if err.status == 404:
                return False
            raise


class AsyncSandboxFiles:
    """Async wrapper around :class:`SandboxFiles`."""

    def __init__(self, sync_files: SandboxFiles) -> None:
        self._sync = sync_files

    async def ls(self, path: str = "") -> list[FileEntry]:
        return await asyncio.to_thread(self._sync.ls, path)

    async def read(self, path: str, *, max_bytes: Optional[int] = None, binary: bool = False) -> Union[str, bytes]:
        return await asyncio.to_thread(self._sync.read, path, max_bytes=max_bytes, binary=binary)

    async def write(self, path: str, content: Union[str, bytes]) -> dict[str, Any]:
        return await asyncio.to_thread(self._sync.write, path, content)

    async def upload(self, remote_path: str, source: Union[bytes, bytearray, str, os.PathLike[str], BinaryIO]) -> dict[str, Any]:
        return await asyncio.to_thread(self._sync.upload, remote_path, source)

    async def download(self, remote_path: str, dest: Optional[Union[str, os.PathLike[str]]] = None) -> bytes:
        return await asyncio.to_thread(self._sync.download, remote_path, dest)

    async def rm(self, path: str, *, recursive: bool = False) -> dict[str, Any]:
        return await asyncio.to_thread(self._sync.rm, path, recursive=recursive)

    async def watch(
        self,
        path: str = "",
        *,
        recursive: bool = True,
        poll_interval: float = 0.25,
        timeout: Optional[float] = None,
    ) -> AsyncIterator[FileWatchEvent]:
        stop_event = threading.Event()
        gen = self._sync.watch(path, recursive=recursive, poll_interval=poll_interval, timeout=timeout, stop_event=stop_event)
        sentinel = object()
        try:
            while True:
                item = await asyncio.to_thread(next, gen, sentinel)
                if item is sentinel:
                    break
                yield item  # type: ignore[misc]
        finally:
            stop_event.set()
            gen.close()


class _AsyncSandboxContext:
    """Awaitable AND async context manager for ``AsyncSandbox.create(...)`` / ``connect(...)``.

    Supports both:
        sbx = await AsyncSandbox.create(...)
    and:
        async with AsyncSandbox.create(...) as sbx:
            ...
    """

    def __init__(self, factory, args: tuple[Any, ...], kwargs: dict[str, Any]) -> None:
        self._factory = factory
        self._args = args
        self._kwargs = kwargs
        self._sbx: Optional[AsyncSandbox] = None

    async def _open(self) -> AsyncSandbox:
        if self._sbx is None:
            sync_sbx = await asyncio.to_thread(self._factory, *self._args, **self._kwargs)
            self._sbx = AsyncSandbox(sync_sbx)
        return self._sbx

    def __await__(self):
        return self._open().__await__()

    async def __aenter__(self) -> AsyncSandbox:
        return await self._open()

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        if self._sbx is not None:
            await self._sbx.__aexit__(exc_type, exc, tb)


class AsyncSandbox:
    """Asyncio ergonomic handle for an Omega Managed Sandbox.

    Supports deterministic cleanup via async context manager:
        async with AsyncSandbox.create(base_url=..., token=..., workspace_id=..., org_id=...) as sbx:
            res = await sbx.exec("uname -a")
    """

    def __init__(self, sync_sandbox: Sandbox) -> None:
        self._sync = sync_sandbox
        self.id = sync_sandbox.id
        self.files = AsyncSandboxFiles(sync_sandbox.files)

    async def __aenter__(self) -> AsyncSandbox:
        return self

    async def __aexit__(self, _exc_type: Any, _exc: Any, _tb: Any) -> None:
        if self._sync._auto_stop and not self._sync._stopped:
            try:
                await self.stop()
            except SandboxError as err:
                if err.status != 404:
                    raise

    @classmethod
    def create(cls, **kwargs: Any) -> _AsyncSandboxContext:
        return _AsyncSandboxContext(Sandbox.create, (), kwargs)

    @classmethod
    def connect(cls, sandbox_id: str, **kwargs: Any) -> _AsyncSandboxContext:
        return _AsyncSandboxContext(Sandbox.connect, (sandbox_id,), kwargs)

    @classmethod
    async def list(cls, **kwargs: Any) -> list[SandboxInfo]:
        return await asyncio.to_thread(Sandbox.list, **kwargs)

    @classmethod
    async def volume_create(cls, name: str, capacity_bytes: int, **kwargs: Any) -> VolumeInfo:
        return await asyncio.to_thread(Sandbox.volume_create, name, capacity_bytes, **kwargs)

    @classmethod
    async def volume_list(cls, **kwargs: Any) -> list[VolumeInfo]:
        return await asyncio.to_thread(Sandbox.volume_list, **kwargs)

    @classmethod
    async def volume_get(cls, volume_id: str, **kwargs: Any) -> VolumeInfo:
        return await asyncio.to_thread(Sandbox.volume_get, volume_id, **kwargs)

    @classmethod
    async def volume_delete(cls, volume_id: str, **kwargs: Any) -> bool:
        return await asyncio.to_thread(Sandbox.volume_delete, volume_id, **kwargs)

    async def info(self) -> SandboxInfo:
        return await asyncio.to_thread(self._sync.info)

    async def exec(self, command: str, **kwargs: Any) -> ExecResult:
        return await asyncio.to_thread(self._sync.exec, command, **kwargs)

    async def exec_stream(self, command: str, **kwargs: Any) -> AsyncIterator[ExecStreamEvent]:
        gen = self._sync.exec_stream(command, **kwargs)
        sentinel = object()
        try:
            while True:
                item = await asyncio.to_thread(next, gen, sentinel)
                if item is sentinel:
                    break
                yield item  # type: ignore[misc]
        finally:
            gen.close()

    async def pause(self) -> SandboxInfo:
        return await asyncio.to_thread(self._sync.pause)

    async def resume(self) -> SandboxInfo:
        return await asyncio.to_thread(self._sync.resume)

    async def hibernate(self) -> SandboxInfo:
        return await asyncio.to_thread(self._sync.hibernate)

    async def snapshot_create(self, name: Optional[str] = None) -> SnapshotInfo:
        return await asyncio.to_thread(self._sync.snapshot_create, name)

    async def snapshot_list(self) -> list[SnapshotInfo]:
        return await asyncio.to_thread(self._sync.snapshot_list)

    async def snapshot_restore(self, snapshot_id: str, **kwargs: Any) -> Union[AsyncSandbox, list[AsyncSandbox]]:
        res = await asyncio.to_thread(self._sync.snapshot_restore, snapshot_id, **kwargs)
        if isinstance(res, list):
            return [AsyncSandbox(s) for s in res]
        return AsyncSandbox(res)

    async def snapshot_delete(self, snapshot_id: str) -> bool:
        return await asyncio.to_thread(self._sync.snapshot_delete, snapshot_id)

    async def fork(self, *, count: int = 1, auto_stop: bool = False) -> Union[AsyncSandbox, list[AsyncSandbox]]:
        res = await asyncio.to_thread(self._sync.fork, count=count, auto_stop=auto_stop)
        if isinstance(res, list):
            return [AsyncSandbox(s) for s in res]
        return AsyncSandbox(res)

    async def ports(self) -> list[PortInfo]:
        return await asyncio.to_thread(self._sync.ports)

    async def preview_url(self, port_or_service_id: Union[int, str]) -> dict[str, Any]:
        return await asyncio.to_thread(self._sync.preview_url, port_or_service_id)

    async def metrics(self) -> SandboxMetrics:
        return await asyncio.to_thread(self._sync.metrics)

    async def logs(self, *, service_id: Optional[str] = None, limit: Optional[int] = None) -> list[SandboxLogEntry]:
        return await asyncio.to_thread(self._sync.logs, service_id=service_id, limit=limit)

    async def isolation_statement(self) -> str:
        return await asyncio.to_thread(self._sync.isolation_statement)

    async def resize(
        self,
        *,
        cpu: Optional[Union[int, float]] = None,
        memory_mb: Optional[int] = None,
        gpu: Optional[str] = None,
        detach_gpu: bool = False,
    ) -> dict[str, Any]:
        return await asyncio.to_thread(
            self._sync.resize, cpu=cpu, memory_mb=memory_mb, gpu=gpu, detach_gpu=detach_gpu
        )

    async def stop(self) -> bool:
        return await asyncio.to_thread(self._sync.stop)
