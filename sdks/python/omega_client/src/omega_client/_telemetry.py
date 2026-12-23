"""Privacy-first PostHog product analytics and scrubbed crash reporting for omega-client.

Zero third-party dependencies (Python 3.10+ stdlib only):
- Respects OMEGA_TELEMETRY=0/false/off/no/disabled, DO_NOT_TRACK=1/true/yes/on,
  CI, PYTEST_CURRENT_TEST, UNITTEST_RUNNING, and ~/.omega/telemetry.json (telemetry: false).
- Safe no-op (0 network requests, 0 disk writes) when opted out or no PostHog key is set
  (OMEGA_POSTHOG_KEY unset and none baked in by the release build).
- Non-blocking background daemon worker thread with exit flush capped at <= 0.5s.
- Strict per-event property allow-list and stack/message scrubber (no prompts, traces, paths, URLs, emails, or secrets).
"""
from __future__ import annotations

import atexit
import functools
import hashlib
import json
import math
import os
import platform
import queue
import re
import sys
import tempfile
import threading
import time
import traceback
import urllib.parse
import urllib.request
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping, Optional

OMEGA_TELEMETRY_ENV = "OMEGA_TELEMETRY"
DO_NOT_TRACK_ENV = "DO_NOT_TRACK"
OMEGA_POSTHOG_KEY_ENV = "OMEGA_POSTHOG_KEY"
OMEGA_POSTHOG_HOST_ENV = "OMEGA_POSTHOG_HOST"
DEFAULT_POSTHOG_HOST = "https://us.i.posthog.com"
SDK_VERSION = "1.9.0"

# Release builds write `_build_config.py` (git-ignored) with the PostHog ingest key and host from the
# publish workflow. Source control holds no key; OMEGA_POSTHOG_KEY / OMEGA_POSTHOG_HOST override both.
try:
    from ._build_config import POSTHOG_HOST as _BUILD_POSTHOG_HOST, POSTHOG_KEY as _BUILD_POSTHOG_KEY
except ImportError:
    _BUILD_POSTHOG_KEY = ""
    _BUILD_POSTHOG_HOST = ""


def _env_or_build(env: Mapping[str, str], name: str, build_value: str) -> str:
    raw = env.get(name)
    return raw if isinstance(raw, str) and raw.strip() else build_value

_DISABLED_VALUES = frozenset({"0", "false", "off", "no", "disabled"})
_ENABLED_DNT_VALUES = frozenset({"1", "true", "yes", "on"})
_FALSE_CI_VALUES = frozenset({"", "0", "false", "off", "no"})
_UUID4_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", re.IGNORECASE)

COMMON_ENVELOPE_PROPERTIES: frozenset[str] = frozenset({
    "surface",
    "omega_version",
    "runtime",
    "runtime_version",
    "os_platform",
    "os_arch",
    "sdk_language",
})

EVENT_ALLOWLIST: dict[str, frozenset[str]] = {
    "sdk_initialized": frozenset({"sdk_client", "has_custom_headers", "has_connect_timeout"}),
    "sdk_run_completed": frozenset({"sdk_client", "operation", "outcome", "duration_ms", "error_class"}),
    "$exception": frozenset({
        "$exception_type",
        "$exception_message",
        "$exception_stack_trace_raw",
        "$exception_fingerprint",
        "$exception_handled",
        "component",
        "operation",
        "error_code",
    }),
}

_SECRET_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\b(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}", re.IGNORECASE), "<redacted-auth>"),
    (re.compile(r"\beyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b"), "<redacted-jwt>"),
    (re.compile(r"\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{10,}\b"), "<redacted-token>"),
    (re.compile(r"\b(?:phc|phx)_[A-Za-z0-9_-]{10,}\b"), "<redacted-token>"),
    (re.compile(r"\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{12,}\b"), "<redacted-token>"),
    (re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b"), "<redacted-token>"),
    (re.compile(r"\bAKIA[0-9A-Z]{16}\b"), "<redacted-token>"),
    (re.compile(r"\bAIza[0-9A-Za-z_-]{20,}\b"), "<redacted-token>"),
    (re.compile(r"\b(?:npm|pypi|studio|omega)[-_][A-Za-z0-9_-]{12,}\b", re.IGNORECASE), "<redacted-token>"),
    (
        re.compile(
            r"""\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|session[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|password|passwd|pwd|authorization|x-api-key|cookie|set-cookie|token|secret)\s*[:=]\s*["']?[^\s"',;})]{4,}["']?""",
            re.IGNORECASE,
        ),
        "<redacted-secret>",
    ),
    (re.compile(r"([?&](?:key|token|api_key|apikey|secret|password|auth|access_token|sig|signature)=)[^&#\s]+", re.IGNORECASE), r"\1<redacted>"),
)

_URL_RE = re.compile(r"\b(?:https?|wss?|postgres(?:ql)?|rediss?|mongodb(?:\+srv)?|amqps?|ftps?|mysql|file)://[^\s)'\"<>]+", re.IGNORECASE)
_EMAIL_RE = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
_IPV4_RE = re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b")
_UNIX_HOME_RE = re.compile(r"(?:/Users|/home)/[^/\s:)'\"]+")
_UNIX_ROOT_RE = re.compile(r"/root(?=/|$)")
_WIN_HOME_RE = re.compile(r"[A-Za-z]:\\Users\\[^\\\s:)'\"]+", re.IGNORECASE)
_WIN_ABS_RE = re.compile(r"[A-Za-z]:\\[^\s)'\"<>]+")
_UNIX_ABS_RE = re.compile(r"(?:^|(?<=[\s(\[\"'':,=]))/(?:var|tmp|private|opt|srv|etc|Volumes|mnt|media|proc|run|usr|lib|home|Users|root)(?:/[^\s)'\"<>]+)*")
_PKG_ANCHOR_RE = re.compile(r"(?:^|[\\/])((?:sdks|packages|omega_client|omega_bridge|site-packages)[\\/][^\s):\"'?#]+)")
_RUN_PATH_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"^/studio/v1/runs/[^/]+/fork$"), "fork"),
    (re.compile(r"^/studio/v1/(?:threads/[^/]+/)?runs/batch$"), "create_batch"),
    (re.compile(r"^/studio/v1/(?:threads/[^/]+/)?runs/stream$"), "stream"),
    (re.compile(r"^/studio/v1/(?:threads/[^/]+/)?runs/wait$"), "wait"),
    (re.compile(r"^/studio/v1/(?:threads/[^/]+/)?runs$"), "create"),
    (re.compile(r"^/studio/v1/runs/[^/]+/join$"), "join"),
    (re.compile(r"^/studio/v1/runs/[^/]+/stream$"), "join_stream"),
)


def classify_run_path(method: str, path: str) -> Optional[str]:
    clean = path.split("?", 1)[0]
    if method == "POST":
        for pat, op in _RUN_PATH_PATTERNS[:5]:
            if pat.match(clean):
                return op
    elif method == "GET":
        for pat, op in _RUN_PATH_PATTERNS[5:]:
            if pat.match(clean):
                return op
    return None


def _collapse_path(raw: str) -> str:
    norm = raw.replace("\\", "/")
    match = _PKG_ANCHOR_RE.search(norm)
    if match is not None:
        return match.group(1).replace("\\", "/")
    clean = norm.split("?", 1)[0].split("#", 1)[0]
    parts = [seg for seg in clean.split("/") if seg]
    return f"<path>/{parts[-1]}" if parts else "<path>"


def scrub_string(
    value: str,
    *,
    max_length: int = 240,
    home_dir: Optional[str] = None,
    workspace_root: Optional[str] = None,
) -> str:
    out = str(value)
    if not out:
        return out

    if workspace_root is None:
        try:
            workspace_root = os.getcwd()
        except Exception:
            workspace_root = None
    if home_dir is None:
        try:
            home_dir = str(Path.home())
        except Exception:
            home_dir = None

    if workspace_root and len(workspace_root) > 1:
        for variant in {workspace_root, workspace_root.replace("\\", "/")}:
            out = out.replace(variant, "<workspace>")
    if home_dir and len(home_dir) > 1:
        for variant in {home_dir, home_dir.replace("\\", "/")}:
            out = out.replace(variant, "<home>")

    out = _URL_RE.sub("<url>", out)
    for pattern, replacement in _SECRET_PATTERNS:
        out = pattern.sub(replacement, out)
    out = _EMAIL_RE.sub("<email>", out)
    out = _IPV4_RE.sub("<ip>", out)
    out = _UNIX_HOME_RE.sub("<home>", out)
    out = _UNIX_ROOT_RE.sub("<home>", out)
    out = _WIN_HOME_RE.sub("<home>", out)
    out = _WIN_ABS_RE.sub(lambda m: _collapse_path(m.group(0)), out)
    out = _UNIX_ABS_RE.sub(lambda m: _collapse_path(m.group(0)), out)

    def _collapse_placeholder(m: re.Match[str]) -> str:
        full = m.group(0)
        prefix = "<home>" if full.startswith("<home>") else "<workspace>"
        rest = full[len(prefix) + 1 :].replace("\\", "/")
        pkg = _PKG_ANCHOR_RE.search(f"/{rest}")
        if pkg is not None:
            return pkg.group(1).replace("\\", "/")
        leaf = rest.rsplit("/", 1)[-1]
        return f"{prefix}/{leaf}" if leaf else prefix

    out = re.sub(r"<(?:home|workspace)>[\\/][^\s)'\"<>]+", _collapse_placeholder, out)

    if len(out) > max_length:
        out = out[: max(0, max_length - 3)] + "..."
    return out


def scrub_stack(stack: str, *, home_dir: Optional[str] = None, workspace_root: Optional[str] = None) -> str:
    if not stack or not stack.strip():
        return ""
    lines = stack.replace("\r\n", "\n").split("\n")[:25]
    scrubbed = "\n".join(
        scrub_string(line, max_length=240, home_dir=home_dir, workspace_root=workspace_root)
        for line in lines
    )
    return scrubbed[:1997] + "..." if len(scrubbed) > 2000 else scrubbed


def compute_fingerprint(exc_type: str, scrubbed_stack: str) -> str:
    frames = [
        re.sub(r"line \d+", "line <n>", line.strip())
        for line in scrubbed_stack.split("\n")
        if line.strip().startswith("File ")
    ][:3]
    basis = f"sdk-python|{exc_type}|{'|'.join(frames)}"
    return hashlib.sha256(basis.encode("utf-8")).hexdigest()[:16]


def resolve_config_dir(env: Mapping[str, str], config_dir: Optional[str] = None) -> Path:
    if config_dir and config_dir.strip():
        return Path(config_dir).expanduser().resolve()
    omega_home = (env.get("OMEGA_HOME") or "").strip()
    if omega_home:
        return Path(omega_home).expanduser().resolve()
    home = (env.get("HOME") or env.get("USERPROFILE") or "").strip()
    if home:
        return Path(home) / ".omega"
    return Path.home() / ".omega"


def normalize_posthog_host(raw: Optional[str]) -> str:
    trimmed = (raw or "").strip()
    if not trimmed:
        return DEFAULT_POSTHOG_HOST
    parsed = urllib.parse.urlsplit(trimmed)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return DEFAULT_POSTHOG_HOST
    if parsed.username or parsed.password:
        return DEFAULT_POSTHOG_HOST
    path = parsed.path.rstrip("/")
    return f"{parsed.scheme}://{parsed.netloc}{path}"


def _read_json_file(path: Path) -> Optional[dict[str, Any]]:
    try:
        if not path.is_file():
            return None
        parsed = json.loads(path.read_text(encoding="utf-8"))
        return parsed if isinstance(parsed, dict) else None
    except Exception:
        return None


def _write_json_atomic(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".telemetry-", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, indent=2)
            handle.write("\n")
        try:
            os.chmod(tmp_name, 0o600)
        except Exception:
            pass
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except Exception:
            pass
        raise


def _is_truthy_ci(raw: Optional[str]) -> bool:
    if raw is None:
        return False
    return raw.strip().lower() not in _FALSE_CI_VALUES


def read_telemetry_status(
    *,
    env: Optional[Mapping[str, str]] = None,
    config_dir: Optional[str] = None,
    api_key: Optional[str] = None,
    host: Optional[str] = None,
    allow_in_test: bool = False,
) -> dict[str, Any]:
    active_env = os.environ if env is None else env
    dir_path = resolve_config_dir(active_env, config_dir)
    primary = _read_json_file(dir_path / "telemetry.json")
    fallback = _read_json_file(dir_path / "config.json")
    stored_flag = (
        primary.get("telemetry")
        if primary is not None and isinstance(primary.get("telemetry"), bool)
        else (fallback.get("telemetry") if fallback is not None and isinstance(fallback.get("telemetry"), bool) else None)
    )
    user_enabled = stored_flag is not False

    resolved_key = api_key if api_key is not None else _env_or_build(active_env, OMEGA_POSTHOG_KEY_ENV, _BUILD_POSTHOG_KEY)
    key_ok = isinstance(resolved_key, str) and bool(resolved_key.strip()) and not any(ch.isspace() for ch in resolved_key.strip())
    resolved_host = normalize_posthog_host(host if host is not None else _env_or_build(active_env, OMEGA_POSTHOG_HOST_ENV, _BUILD_POSTHOG_HOST))

    omega_tel = (active_env.get(OMEGA_TELEMETRY_ENV) or "").strip().lower()
    if omega_tel in _DISABLED_VALUES:
        return {"enabled": False, "user_enabled": user_enabled, "configured": key_ok, "source": "env:OMEGA_TELEMETRY", "host": resolved_host}

    dnt = (active_env.get(DO_NOT_TRACK_ENV) or "").strip().lower()
    if dnt in _ENABLED_DNT_VALUES:
        return {"enabled": False, "user_enabled": user_enabled, "configured": key_ok, "source": "env:DO_NOT_TRACK", "host": resolved_host}

    if _is_truthy_ci(active_env.get("CI")):
        return {"enabled": False, "user_enabled": user_enabled, "configured": key_ok, "source": "env:CI", "host": resolved_host}

    if not allow_in_test:
        if _is_truthy_ci(active_env.get("PYTEST_CURRENT_TEST")) or _is_truthy_ci(active_env.get("UNITTEST_RUNNING")):
            return {"enabled": False, "user_enabled": user_enabled, "configured": key_ok, "source": "env:test", "host": resolved_host}
        if (active_env.get("NODE_ENV") or "").strip().lower() == "test":
            return {"enabled": False, "user_enabled": user_enabled, "configured": key_ok, "source": "env:test", "host": resolved_host}

    if stored_flag is False:
        return {"enabled": False, "user_enabled": False, "configured": key_ok, "source": "config", "host": resolved_host}

    return {
        "enabled": True,
        "user_enabled": user_enabled,
        "configured": key_ok,
        "source": "config" if stored_flag is True else "default",
        "host": resolved_host,
    }


def sanitize_event(
    event: str,
    raw_properties: Optional[Mapping[str, Any]],
    envelope: Mapping[str, Any],
    *,
    home_dir: Optional[str] = None,
    workspace_root: Optional[str] = None,
) -> Optional[dict[str, Any]]:
    allowed = EVENT_ALLOWLIST.get(event)
    if allowed is None:
        return None
    out: dict[str, Any] = {}

    def _assign(key: str, val: Any) -> None:
        if isinstance(val, bool):
            out[key] = val
        elif isinstance(val, (int, float)) and not isinstance(val, bool):
            if math.isfinite(val):
                out[key] = val
        elif isinstance(val, str):
            if key == "$exception_stack_trace_raw":
                out[key] = scrub_stack(val, home_dir=home_dir, workspace_root=workspace_root)
            elif key == "$exception_message":
                out[key] = scrub_string(val, max_length=240, home_dir=home_dir, workspace_root=workspace_root)
            else:
                out[key] = scrub_string(val, max_length=120, home_dir=home_dir, workspace_root=workspace_root)

    for key in COMMON_ENVELOPE_PROPERTIES:
        if key in envelope and envelope[key] is not None:
            _assign(key, envelope[key])
    if raw_properties is not None:
        for key in allowed:
            if key in raw_properties:
                _assign(key, raw_properties[key])
    return out


class PythonTelemetryClient:
    """Non-blocking background PostHog capture + scrubbed crash reporting client."""

    def __init__(
        self,
        *,
        env: Optional[Mapping[str, str]] = None,
        config_dir: Optional[str] = None,
        api_key: Optional[str] = None,
        host: Optional[str] = None,
        allow_in_test: bool = False,
        max_batch_size: int = 20,
        max_queue_size: int = 100,
        flush_timeout_s: float = 0.5,
        home_dir: Optional[str] = None,
        workspace_root: Optional[str] = None,
    ) -> None:
        self._env = env
        self._config_dir = config_dir
        self._api_key = api_key
        self._host = host
        self._allow_in_test = allow_in_test
        self._max_batch_size = max(1, max_batch_size)
        self._flush_timeout_s = max(0.05, min(flush_timeout_s, 0.5))
        self._home_dir = home_dir
        self._workspace_root = workspace_root
        self._install_id: Optional[str] = None
        self._queue: queue.Queue[dict[str, Any]] = queue.Queue(maxsize=max(self._max_batch_size, max_queue_size))
        self._lock = threading.Lock()
        self._worker: Optional[threading.Thread] = None
        self._stop_event = threading.Event()
        self._flush_event = threading.Event()
        self._closed = False
        self._envelope: dict[str, Any] = {
            "surface": "sdk-python",
            "omega_version": SDK_VERSION,
            "runtime": "python",
            "runtime_version": f"{sys.version_info.major}.{sys.version_info.minor}",
            "os_platform": sys.platform,
            "os_arch": platform.machine() or "unknown",
            "sdk_language": "python",
        }

    def get_status(self) -> dict[str, Any]:
        return read_telemetry_status(
            env=self._env,
            config_dir=self._config_dir,
            api_key=self._api_key,
            host=self._host,
            allow_in_test=self._allow_in_test,
        )

    def _resolve_api_key(self) -> Optional[str]:
        active_env = os.environ if self._env is None else self._env
        raw = self._api_key if self._api_key is not None else _env_or_build(active_env, OMEGA_POSTHOG_KEY_ENV, _BUILD_POSTHOG_KEY)
        if not isinstance(raw, str):
            return None
        trimmed = raw.strip()
        return trimmed if trimmed and not any(ch.isspace() for ch in trimmed) else None

    def _get_or_create_install_id(self) -> str:
        if self._install_id is not None:
            return self._install_id
        active_env = os.environ if self._env is None else self._env
        dir_path = resolve_config_dir(active_env, self._config_dir)
        tel_path = dir_path / "telemetry.json"
        primary = _read_json_file(tel_path)
        fallback = _read_json_file(dir_path / "config.json")
        candidate = (primary or {}).get("installId") or (fallback or {}).get("installId")
        if isinstance(candidate, str) and _UUID4_RE.match(candidate):
            self._install_id = candidate
            return candidate
        fresh = str(uuid.uuid4())
        self._install_id = fresh
        try:
            next_data = {**(primary or {}), "installId": fresh, "updatedAt": datetime.now(timezone.utc).isoformat()}
            _write_json_atomic(tel_path, next_data)
        except Exception:
            pass
        return fresh

    def _ensure_worker(self) -> None:
        with self._lock:
            if self._worker is not None or self._closed:
                return
            worker = threading.Thread(target=self._run_worker, name="omega-telemetry", daemon=True)
            worker.start()
            self._worker = worker

    def _drain_batch(self) -> list[dict[str, Any]]:
        batch: list[dict[str, Any]] = []
        while len(batch) < self._max_batch_size:
            try:
                batch.append(self._queue.get_nowait())
            except queue.Empty:
                break
        return batch

    def _send_batch(self, batch: list[dict[str, Any]], timeout_s: float) -> bool:
        if not batch:
            return True
        status = self.get_status()
        if not status["enabled"] or not status["configured"]:
            return False
        api_key = self._resolve_api_key()
        if api_key is None:
            return False
        endpoint = f"{status['host']}/batch/"
        body = json.dumps({"api_key": api_key, "batch": batch}).encode("utf-8")
        req = urllib.request.Request(
            endpoint,
            data=body,
            headers={"content-type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout_s) as resp:
                return 200 <= getattr(resp, "status", 200) < 300
        except Exception:
            return False

    def _run_worker(self) -> None:
        while not self._stop_event.is_set():
            self._flush_event.wait(timeout=2.0)
            self._flush_event.clear()
            batch = self._drain_batch()
            if batch:
                self._send_batch(batch, timeout_s=min(2.0, max(self._flush_timeout_s, 0.5)))

    def capture(self, event: str, properties: Optional[Mapping[str, Any]] = None) -> bool:
        try:
            if self._closed:
                return False
            status = self.get_status()
            if not status["enabled"] or not status["configured"]:
                return False
            sanitized = sanitize_event(
                event,
                properties,
                self._envelope,
                home_dir=self._home_dir,
                workspace_root=self._workspace_root,
            )
            if sanitized is None:
                return False
            item = {
                "event": event,
                "distinct_id": self._get_or_create_install_id(),
                "timestamp": datetime.now(timezone.utc).isoformat(),
                "properties": sanitized,
            }
            try:
                self._queue.put_nowait(item)
            except queue.Full:
                try:
                    self._queue.get_nowait()
                    self._queue.put_nowait(item)
                except Exception:
                    return False
            self._ensure_worker()
            if self._queue.qsize() >= self._max_batch_size:
                self._flush_event.set()
            return True
        except Exception:
            return False

    def capture_exception(
        self,
        exc: BaseException,
        *,
        component: str = "sdk",
        handled: bool = True,
        operation: Optional[str] = None,
        error_code: Optional[str] = None,
    ) -> bool:
        try:
            exc_type = re.sub(r"[^A-Za-z0-9_.$:-]", "", type(exc).__name__)[:64] or "Exception"
            tb_text = "".join(traceback.format_exception(type(exc), exc, exc.__traceback__))
            scrubbed_stack = scrub_stack(tb_text, home_dir=self._home_dir, workspace_root=self._workspace_root)
            props: dict[str, Any] = {
                "$exception_type": exc_type,
                "$exception_message": scrub_string(str(exc), max_length=240, home_dir=self._home_dir, workspace_root=self._workspace_root),
                "$exception_stack_trace_raw": scrubbed_stack,
                "$exception_fingerprint": compute_fingerprint(exc_type, scrubbed_stack),
                "$exception_handled": bool(handled),
                "component": scrub_string(component, max_length=64, home_dir=self._home_dir, workspace_root=self._workspace_root) or "sdk",
            }
            if operation is not None:
                props["operation"] = operation
            if error_code is not None:
                props["error_code"] = error_code
            return self.capture("$exception", props)
        except Exception:
            return False

    def flush(self, timeout_s: Optional[float] = None) -> bool:
        deadline_s = self._flush_timeout_s if timeout_s is None else max(0.05, min(timeout_s, 0.5))
        batch = self._drain_batch()
        if not batch:
            return True
        return self._send_batch(batch, timeout_s=deadline_s)

    def shutdown(self, timeout_s: Optional[float] = None) -> None:
        if self._closed:
            return
        deadline_s = self._flush_timeout_s if timeout_s is None else max(0.05, min(timeout_s, 0.5))
        self._stop_event.set()
        self._flush_event.set()
        try:
            self.flush(timeout_s=deadline_s)
        except Exception:
            pass
        finally:
            self._closed = True


_default_client: Optional[PythonTelemetryClient] = None
_atexit_registered = False


def get_default_client() -> PythonTelemetryClient:
    global _default_client, _atexit_registered
    if _default_client is None:
        _default_client = PythonTelemetryClient()
        if not _atexit_registered:
            _atexit_registered = True
            atexit.register(lambda: _default_client.shutdown(0.5) if _default_client is not None else None)
    return _default_client


def set_default_client_for_tests(client: Optional[PythonTelemetryClient]) -> None:
    global _default_client
    _default_client = client


def track_init(sdk_client: str, *, has_custom_headers: bool = False, has_connect_timeout: bool = False) -> None:
    try:
        get_default_client().capture(
            "sdk_initialized",
            {
                "sdk_client": sdk_client,
                "has_custom_headers": bool(has_custom_headers),
                "has_connect_timeout": bool(has_connect_timeout),
            },
        )
    except Exception:
        pass


def track_run_outcome(
    sdk_client: str,
    operation: str,
    started_at: float,
    outcome: str,
    exc: Optional[BaseException] = None,
) -> None:
    try:
        client = get_default_client()
        duration_ms = max(0, int((time.monotonic() - started_at) * 1000))
        props: dict[str, Any] = {
            "sdk_client": sdk_client,
            "operation": operation,
            "outcome": outcome,
            "duration_ms": duration_ms,
        }
        if exc is not None:
            props["error_class"] = type(exc).__name__[:64]
        client.capture("sdk_run_completed", props)
        if exc is not None and outcome == "failed":
            code = getattr(exc, "code", None)
            client.capture_exception(
                exc,
                component=f"sdk.{operation}",
                handled=True,
                operation=operation,
                error_code=code if isinstance(code, str) else None,
            )
    except Exception:
        pass


def wrap_client_open(orig_open):
    """Wrap Client._open to track run telemetry without shifting line numbers in __init__.py."""
    @functools.wraps(orig_open)
    def _wrapped(self, method, path, *args, **kwargs):
        op = classify_run_path(method, path)
        if op is None:
            return orig_open(self, method, path, *args, **kwargs)
        started = time.monotonic()
        kind = getattr(self, "_sdk_client_kind", "sync")
        try:
            response = orig_open(self, method, path, *args, **kwargs)
            track_run_outcome(kind, op, started, "succeeded")
            return response
        except BaseException as exc:
            outcome = "timeout" if isinstance(exc, TimeoutError) else "failed"
            track_run_outcome(kind, op, started, outcome, exc)
            raise
    return _wrapped


def instrument_client_class(client_cls) -> None:
    """Attach zero-line-shift init and run telemetry hooks onto omega_client.Client."""
    if getattr(client_cls, "_omega_telemetry_installed", False):
        return
    orig_init = client_cls.__init__
    orig_open = client_cls._open

    @functools.wraps(orig_init)
    def _wrapped_init(self, *args, **kwargs):
        orig_init(self, *args, **kwargs)
        self._sdk_client_kind = "sync"
        track_init(
            "sync",
            has_custom_headers=bool(getattr(self, "_headers", None)),
            has_connect_timeout=getattr(self, "connect_timeout", None) is not None,
        )

    client_cls.__init__ = _wrapped_init
    client_cls._open = wrap_client_open(orig_open)
    client_cls._omega_telemetry_installed = True
