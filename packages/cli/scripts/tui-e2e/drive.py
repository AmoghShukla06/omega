#!/usr/bin/env python3
"""Run the credential-free chat TUI journey under script(1) and produce one receipt."""
from __future__ import annotations

import argparse
import fcntl
import functools
import hashlib
import json
import os
import pty
import re
import shlex
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import threading
import time
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Callable, Iterable, Literal

from fixture_daemon import DUMMY_BEARER, FixtureDaemon, FixtureReceipt, receipt_json
from validate import MILESTONE_COUNT, TRANSCRIPT_MILESTONES, Result, clean_stream, redact, receipt, validate_stream

Platform = Literal["darwin", "linux"]
REAL_PROVIDER_EXPECTED_RESPONSE = "OMEGA_OAUTH_TUI_OK"
REAL_PROVIDER_RUNTIME_EVIDENCE_ENV = "OMEGA_TUI_AGENT_PARITY_EVIDENCE_OUT"
REAL_PROVIDER_RUNTIME_EVIDENCE_FILE = "real-provider.runtime-evidence.json"
REAL_PROVIDER_ISOLATION_FILE = "real-provider.isolation.json"
REAL_PROVIDER_RUNTIME_CONFIG_WITNESS_ENV = "TUI_SIM_RELEASE_RUNTIME_LIMITS_WITNESS_PATH"
REAL_PROVIDER_RUNTIME_CONFIG_WITNESS_FILE = "real-provider.runtime-config.json"
REAL_PROVIDER_RELEASE_GATE_ENV = "TUI_SIM_TERMINAL_BENCH_RELEASE_GATE"
REAL_PROVIDER_LLM_TIMEOUT_ENV = "OMEGA_TB_LLM_CALL_TIMEOUT_MS"
REAL_PROVIDER_MAX_TURNS_ENV = "OMEGA_TB_MAX_TURNS"
REAL_PROVIDER_TOOL_TIMEOUT_ENV = "OMEGA_TB_TOOL_TIMEOUT_MS"
REAL_PROVIDER_HARD_ISOLATION_ENV = "OMEGA_TUI_SIM_HARD_ISOLATION"
REAL_PROVIDER_SANDBOX_IMAGE_ENV = "OMEGA_TUI_SIM_SANDBOX_IMAGE"
REAL_PROVIDER_ALLOWED_TOOLS_ENV = "OMEGA_TUI_SIM_ALLOWED_TOOLS"
REAL_PROVIDER_BROWSER_ORIGINS_ENV = "OMEGA_TUI_SIM_ALLOWED_BROWSER_ORIGINS"
REAL_PROVIDER_SANDBOX_ENV = "OMEGA_TUI_SIM_SANDBOX_ENV"
REAL_PROVIDER_ISOLATION_RECEIPT_ENV = "OMEGA_TUI_SIM_ISOLATION_RECEIPT"
REAL_PROVIDER_DOCKER_BIN_ENV = "TUI_SIM_RELEASE_DOCKER_BIN"
REAL_PROVIDER_DOCKER_BIN_SHA256_ENV = "TUI_SIM_RELEASE_DOCKER_BIN_SHA256"
REAL_PROVIDER_DEFAULT_ALLOWED_TOOLS = "[\"tool_search\"]"
RELEASE_BACKEND = "openai"
RELEASE_PROVIDER = "openai"
RELEASE_PROVIDER_ID = "gpt-5.6-terra"
RELEASE_MODEL = "gpt-5.6-terra"
SHA256_PATTERN = re.compile(r"^[0-9a-f]{64}$")

OWNED_OUTPUT_ENTRIES = (
    "workspace",
    "omega-home",
    "omega-home-local-narrow",
    "managed.raw",
    "managed-resume.raw",
    "managed-40.raw",
    "local-60.raw",
    "sigterm.raw",
    "sigterm.pid",
    "sighup.raw",
    "sighup.pid",
    "real-provider.raw",
    REAL_PROVIDER_RUNTIME_EVIDENCE_FILE,
    REAL_PROVIDER_ISOLATION_FILE,
    REAL_PROVIDER_RUNTIME_CONFIG_WITNESS_FILE,
    "real-provider.json",
    "receipt.json",
)


def resolve_repo_root(start: Path | None = None) -> Path:
    """Find the checkout from this script, never from a developer-specific path."""
    override = os.environ.get("TUI_E2E_REPO")
    if override:
        root = Path(override).expanduser().resolve()
        if (root / "packages/cli/package.json").is_file():
            return root
        raise RuntimeError("TUI_E2E_REPO does not contain packages/cli/package.json")
    current = (start or Path(__file__)).resolve()
    for candidate in (current, *current.parents):
        if (candidate / "packages/cli/package.json").is_file() and (candidate / "pnpm-workspace.yaml").is_file():
            return candidate
    raise RuntimeError("could not locate repository root from tui-e2e script")


def script_argv(platform: Platform, recording: Path, command: list[str]) -> list[str]:
    """Return the stable BSD or util-linux script(1) invocation for one child command."""
    if platform == "darwin":
        # BSD script: file and command remain separate argv entries; -e preserves child status.
        return ["script", "-q", "-e", str(recording), *command]
    if platform == "linux":
        # util-linux script: -c takes one shell string; -e retains the child exit status.
        return ["script", "-q", "-e", "-c", shlex.join(command), str(recording)]
    raise ValueError(f"unsupported platform: {platform}")


def host_platform() -> Platform:
    if sys.platform == "darwin":
        return "darwin"
    if sys.platform.startswith("linux"):
        return "linux"
    raise RuntimeError(f"script(1) adapter supports only Darwin and Linux, not {sys.platform}")


def resolve_node_executable() -> str:
    """Resolve Node once from the invoking environment, without starting a login shell."""
    node = shutil.which("node")
    if node is None:
        raise RuntimeError("could not find node on the inherited PATH")
    return node


def reset_journey_output(output_dir: Path) -> None:
    """Remove only harness-owned state so repeated runs cannot inherit a managed cursor."""
    output_dir.mkdir(parents=True, exist_ok=True)
    for name in OWNED_OUTPUT_ENTRIES:
        target = output_dir / name
        if target.is_symlink() or target.is_file():
            target.unlink(missing_ok=True)
        elif target.is_dir():
            shutil.rmtree(target)


def cli_command(node: str, root: Path, *args: str) -> list[str]:
    """Build direct CLI argv so the selected Node runtime survives the PTY adapter."""
    return [node, str(root / "packages/cli/dist/index.js"), *args]


def set_winsize(fd: int, rows: int, columns: int) -> None:
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))


def terminate_process_group(process: subprocess.Popen[bytes], timeout: float = 3.0) -> None:
    """Terminate only this runner's session/process group, then guarantee it is gone."""
    if process.poll() is not None:
        return
    try:
        os.killpg(process.pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    try:
        process.wait(timeout=timeout)
        return
    except subprocess.TimeoutExpired:
        pass
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except ProcessLookupError:
        return
    process.wait(timeout=timeout)


def process_group_is_empty(process_group: int, timeout: float = 2.0) -> bool:
    """Wait until the PTY runner's isolated process group has no remaining members."""
    deadline = time.monotonic() + timeout
    while True:
        try:
            os.killpg(process_group, 0)
        except ProcessLookupError:
            return True
        except PermissionError:
            return False
        if time.monotonic() >= deadline:
            return False
        time.sleep(0.02)


def marker_in(text: str, marker: str, compact: bool = False) -> bool:
    """Match a marker; compact ignores whitespace so a token the terminal hard-wrapped still counts."""
    if compact:
        return "".join(marker.split()) in "".join(text.split())
    return marker in text


def committed_terminal_contains(captured: bytearray, marker: bytes, rows: int, columns: int, compact: bool = False) -> bool:
    """Search reconstructed, committed Ink frames rather than unstable differential-render bytes."""
    if b"\x1b[?2026l" not in captured:
        return False
    try:
        visible_marker = marker.decode("utf-8")
    except UnicodeDecodeError:
        return False
    frames = terminal_frames(bytes(captured).decode("utf-8", "replace"), rows, columns)
    return any(marker_in("\n".join(frame), visible_marker, compact) for frame in frames)


TERMINAL_PARSE_TAIL_BYTES = 256 * 1024


def committed_terminal_latest_contains(captured: bytearray, marker: bytes, rows: int, columns: int, compact: bool = False) -> bool:
    """Search only the newest committed frame without reparsing an unbounded capture history."""
    try:
        visible_marker = marker.decode("utf-8")
    except UnicodeDecodeError:
        return False
    raw = bytes(captured[-TERMINAL_PARSE_TAIL_BYTES:])
    frames = terminal_frames(raw.decode("utf-8", "replace"), rows, columns)
    return bool(frames) and marker_in("\n".join(frames[-1]), visible_marker, compact)


@dataclass(frozen=True)
class InputAction:
    delay: float
    kind: Literal["write", "resize", "wait_for"]
    data: bytes = b""
    rows: int = 0
    columns: int = 0
    timeout: float = 5.0
    latest: bool = False
    metric: str | None = None
    compact: bool = False


@dataclass(frozen=True)
class PtyRun:
    exit_code: int
    recording: str
    terminal_output: str
    resized: bool
    process_group_empty: bool


class PtyMilestoneTimeout(RuntimeError):
    """Raised only when a PTY milestone deadline expires while the child is alive."""


class PtyProcessExited(RuntimeError):
    """Raised when the child exits before a requested milestone is observed."""

    def __init__(self, message: str, exit_code: int | None) -> None:
        super().__init__(message)
        self.exit_code = exit_code


class PtyProcessTimeout(RuntimeError):
    """Raised when the child remains alive past the overall PTY deadline."""

    def __init__(self, message: str, exit_code: int | None) -> None:
        super().__init__(message)
        self.exit_code = exit_code


@dataclass(frozen=True)
class ReleaseRuntimeConfigEvidence:
    proof_observed: bool = False
    proof_matched: bool = False
    oauth_account_binding: str | None = None

    def public_json(self) -> dict[str, object]:
        return {
            "proofObserved": self.proof_observed,
            "proofMatched": self.proof_matched,
            "oauthAccountBinding": self.oauth_account_binding,
        }


@dataclass(frozen=True)
class ReleaseRuntimeEvidence:
    proof_observed: bool = False
    proof_matched: bool = False
    execution_kind: str | None = None
    receipt_protocol: str | None = None
    receipt_fingerprint: str | None = None
    attestation_protocol: str | None = None
    attestation_fingerprint: str | None = None
    profile_id: str | None = None
    composition_fingerprint: str | None = None
    archive_sha256: str | None = None
    provider_operation_count: int = 0
    provider_attempt_count: int = 0
    provider_receipt_hashes: tuple[str, ...] = ()
    terminal_tool_operation_count: int = 0
    terminal_tool_receipt_hashes: tuple[str, ...] = ()
    completed_model_turns: int | None = None
    max_completed_model_turn_index: int | None = None
    completed_tool_operations: int | None = None
    max_completed_tool_duration_ms: int | None = None
    completed_terminal_tool_operations: int | None = None
    max_completed_terminal_tool_duration_ms: int | None = None
    max_completed_provider_operation_duration_ms: int | None = None

    def public_json(self) -> dict[str, object]:
        return {
            "proofObserved": self.proof_observed,
            "proofMatched": self.proof_matched,
            "executionKind": self.execution_kind,
            "receiptProtocol": self.receipt_protocol,
            "receiptFingerprint": self.receipt_fingerprint,
            "attestationProtocol": self.attestation_protocol,
            "attestationFingerprint": self.attestation_fingerprint,
            "profileId": self.profile_id,
            "compositionFingerprint": self.composition_fingerprint,
            "archiveSha256": self.archive_sha256,
            "providerOperationCount": self.provider_operation_count,
            "providerAttemptCount": self.provider_attempt_count,
            "providerReceiptHashes": list(self.provider_receipt_hashes),
            "terminalToolOperationCount": self.terminal_tool_operation_count,
            "terminalToolReceiptHashes": list(self.terminal_tool_receipt_hashes),
            "completedModelTurns": self.completed_model_turns,
            "maxCompletedModelTurnIndex": self.max_completed_model_turn_index,
            "completedToolOperations": self.completed_tool_operations,
            "maxCompletedToolDurationMs": self.max_completed_tool_duration_ms,
            "completedTerminalToolOperations": self.completed_terminal_tool_operations,
            "maxCompletedTerminalToolDurationMs": self.max_completed_terminal_tool_duration_ms,
            "maxCompletedProviderOperationDurationMs": self.max_completed_provider_operation_duration_ms,
        }


@dataclass(frozen=True)
class HardIsolationEvidence:
    proof_observed: bool = False
    proof_matched: bool = False

    def public_json(self) -> dict[str, bool]:
        return {
            "proofObserved": self.proof_observed,
            "proofMatched": self.proof_matched,
        }


def run_under_script(
    *,
    platform: Platform,
    recording: Path,
    command: list[str],
    actions: Iterable[InputAction],
    env: dict[str, str] | None = None,
    timeout: float = 45.0,
    rows: int = 30,
    columns: int = 110,
    timing: dict[str, object] | None = None,
    before_exit: Callable[[], object] | None = None,
) -> PtyRun:
    """Run script with a real parent terminal, isolated process group, and deterministic input.

    ``before_exit`` runs immediately before a literal ``/exit`` write, while the child is still alive.
    """
    recording.parent.mkdir(parents=True, exist_ok=True)
    master, slave = pty.openpty()
    set_winsize(master, rows, columns)
    process = subprocess.Popen(
        script_argv(platform, recording, command),
        stdin=slave,
        stdout=slave,
        stderr=subprocess.PIPE,
        start_new_session=True,
        close_fds=True,
        env=env,
    )
    os.close(slave)
    captured = bytearray()
    stop_reader = threading.Event()

    def drain() -> None:
        while not stop_reader.is_set():
            try:
                chunk = os.read(master, 4096)
            except OSError:
                return
            if not chunk:
                return
            captured.extend(chunk)

    reader = threading.Thread(target=drain, daemon=True)
    reader.start()
    resized = False
    active_rows = rows
    active_columns = columns
    stderr_bytes = b""
    started_at = time.monotonic()
    last_submit_at: float | None = None
    try:
        for action in actions:
            time.sleep(action.delay)
            if process.poll() is not None:
                break
            if action.kind == "write":
                if before_exit is not None and action.data == b"/exit":
                    before_exit()
                os.write(master, action.data)
                if action.data == b"\r":
                    last_submit_at = time.monotonic()
            elif action.kind == "resize":
                set_winsize(master, action.rows, action.columns)
                os.killpg(process.pid, signal.SIGWINCH)
                resized = True
                active_rows = action.rows
                active_columns = action.columns
            else:
                contains = committed_terminal_latest_contains if action.latest else committed_terminal_contains
                if action.compact:
                    contains = functools.partial(contains, compact=True)
                deadline = time.monotonic() + max(0.0, action.timeout)
                while (
                    not contains(captured, action.data, active_rows, active_columns)
                    and process.poll() is None
                    and time.monotonic() < deadline
                ):
                    time.sleep(0.02)
                if contains(captured, action.data, active_rows, active_columns) and timing is not None and action.metric is not None:
                    timing[action.metric] = round((time.monotonic() - (last_submit_at or started_at)) * 1000)
                if not contains(captured, action.data, active_rows, active_columns):
                    if process.poll() is not None:
                        raise PtyProcessExited(
                            "PTY TUI exited before reaching the requested output milestone",
                            process.returncode,
                        )
                    raise PtyMilestoneTimeout("PTY TUI did not reach the requested output milestone before the deadline")
        try:
            process.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            terminate_process_group(process)
            raise PtyProcessTimeout(f"PTY TUI did not exit within {timeout:.0f}s", process.returncode)
    finally:
        terminate_process_group(process)
        stop_reader.set()
        try:
            os.close(master)
        except OSError:
            pass
        reader.join(timeout=1)
        if process.stderr is not None:
            stderr_bytes = process.stderr.read()
            process.stderr.close()
    stderr = stderr_bytes.decode("utf-8", "replace")
    if stderr:
        raise RuntimeError(f"script(1) failed: {stderr.strip()}")
    return PtyRun(
        process.returncode or 0,
        str(recording),
        captured.decode("utf-8", "replace"),
        resized,
        process_group_is_empty(process.pid),
    )


def ensure_built(root: Path, skip_build: bool, node: str) -> None:
    entry = root / "packages/cli/dist/index.js"
    if not entry.is_file() and skip_build:
        raise RuntimeError("packages/cli/dist/index.js is absent and --skip-build was requested")
    if not entry.is_file():
        subprocess.run(["pnpm", "--filter", "@omega/cli", "build"], cwd=root, check=True)
    smoke = subprocess.run([node, str(entry), "chat", "--help"], cwd=root, text=True, capture_output=True)
    if smoke.returncode != 0 or "omega chat" not in smoke.stdout:
        raise RuntimeError("built CLI launch/install smoke failed")


def demo_actions() -> list[InputAction]:
    return [
        InputAction(1.5, "write", b"/the"),
        InputAction(0.3, "write", b"\x1b"),
        InputAction(0.2, "write", b"\x15"),
        # Keep text and Return separate. Ink treats a coalesced "text\\r" chunk as a
        # paste and inserts a newline rather than submitting the composer.
        InputAction(0.2, "write", b"hello world"),
        InputAction(0.1, "write", b"\r"),
        InputAction(0.8, "resize", rows=24, columns=88),
        InputAction(0.7, "write", b"\x12"),
        InputAction(0.1, "write", b"hel"),
        InputAction(0.1, "write", b"\r"),
        InputAction(0.2, "write", b"\x15"),
        InputAction(0.1, "write", b"cancel this turn"),
        InputAction(0.1, "write", b"\r"),
        InputAction(0.1, "write", b"\x1b"),
        InputAction(0.4, "write", b"/society-mode on"),
        InputAction(0.1, "write", b"\x1b"),
        InputAction(0.1, "write", b"\r"),
        InputAction(0.3, "write", b"safe fixture task"),
        InputAction(0.1, "write", b"\r"),
        InputAction(1.5, "write", b"/exit"),
        InputAction(0.1, "write", b"\r"),
    ]


def managed_actions() -> list[InputAction]:
    """Drive one managed task, cancel it through the controller, then leave the TUI."""
    return [
        # The disposable workspace has no existing trust receipt. Esc is the product's safe
        # reduced-mode gesture (T4: bare t/r are inert and must not be typed at the ceremony).
        InputAction(4.0, "write", b"\x1b"),
        InputAction(0.5, "write", b"managed fixture task"),
        InputAction(0.1, "write", b"\r"),
        InputAction(0.1, "resize", rows=24, columns=88),
        # The fixture delivers references after its forced SSE reconnect, then remains active
        # long enough for Ctrl-C to call the managed cancel/control-status API.
        # The artifact is published after the streamed event, so it is the stable pre-cancel
        # milestone even when narrow reflow moves the earlier response out of a committed frame.
        InputAction(0.0, "wait_for", b"fixture-report.txt", timeout=10.0),
        InputAction(0.1, "write", b"\x03"),
        # Do not type `/exit` over the composer while the asynchronous cancel receipt is still pending.
        InputAction(0.0, "wait_for", b"managed cancel confirmed", timeout=10.0),
        InputAction(0.1, "write", b"/exit"),
        InputAction(0.1, "write", b"\r"),
    ]


def managed_narrow_actions() -> list[InputAction]:
    """Exercise the managed trust prompt, cancellation, and exit at 40 columns."""
    return [
        InputAction(4.0, "write", b"\x1b"),
        InputAction(0.5, "write", b"managed fixture task"),
        InputAction(0.1, "write", b"\r"),
        InputAction(0.0, "wait_for", b"fixture-report.txt", timeout=10.0),
        InputAction(0.1, "write", b"\x03"),
        InputAction(0.0, "wait_for", b"managed cancel confirmed", timeout=10.0),
        InputAction(0.1, "write", b"/exit"),
        InputAction(0.1, "write", b"\r"),
    ]


def managed_resume_actions() -> list[InputAction]:
    """Restart the TUI, browse durable managed sessions, and select the fixture conversation."""
    return [
        # TUI-B08: Esc on the trust card means "decide later" and saves nothing, so the card opens again on
        # this second launch. Dismiss it first, as the other trust journeys do, or /sessions is kept as a draft.
        InputAction(4.0, "write", b"\x1b"),
        InputAction(0.5, "write", b"/sessions"),
        InputAction(0.1, "write", b"\r"),
        # Session listing is an SDK round trip. Wait for the picker to own input before selecting,
        # otherwise the following `/exit` can land in the composer while the picker is still loading.
        InputAction(2.5, "write", b"\r"),
        InputAction(1.5, "write", b"/exit"),
        InputAction(0.1, "write", b"\r"),
    ]


def local_narrow_actions() -> list[InputAction]:
    """Exercise the local process overlay and composer at 60 columns."""
    return [
        InputAction(4.0, "write", b"\x1b"),
        InputAction(0.5, "write", b"/processes"),
        InputAction(0.1, "write", b"\r"),
        InputAction(0.0, "wait_for", b"nothing running right now", timeout=10.0),
        InputAction(0.1, "write", b"\x1b"),
        InputAction(0.3, "write", b"local narrow prompt"),
        InputAction(0.1, "write", b"\r"),
        InputAction(0.0, "wait_for", b"Echo: local narrow prompt", timeout=10.0),
        # Allow post-turn session checkpoint & idle composer settle before typing /exit so the settled frame is captured.
        InputAction(0.8, "write", b"/exit"),
        InputAction(0.1, "write", b"\r"),
    ]


def local_narrow_args(root: Path, node: str, workspace: str) -> list[str]:
    """Use lean only for the synthetic echo/layout fixture, never the live provider gate."""
    return cli_command(
        node,
        root,
        "chat",
        "--tui",
        "--fullscreen",
        "--local",
        "--lean",
        "--no-onboarding",
        "--backend",
        "echo",
        "--workspace",
        workspace,
    )


def terminal_frames(raw: str, rows: int, columns: int) -> tuple[tuple[str, ...], ...]:
    """Render the small ANSI subset emitted by Ink into bounded synchronized alternate-screen frames."""
    blank = [" "] * columns
    screen = [blank.copy() for _ in range(rows)]
    normal = [blank.copy() for _ in range(rows)]
    last_alternate: list[list[str]] | None = None
    frames: list[tuple[str, ...]] = []
    row = column = 0
    saved = (0, 0)

    def erase_line(mode: int) -> None:
        start, end = (0, columns) if mode == 2 else ((0, column + 1) if mode == 1 else (column, columns))
        screen[row][start:end] = [" "] * (end - start)

    def erase_screen(mode: int) -> None:
        if mode == 2:
            for line in screen:
                line[:] = blank
            return
        if mode == 0:
            erase_line(0)
            for line in screen[row + 1 :]:
                line[:] = blank
        elif mode == 1:
            for line in screen[:row]:
                line[:] = blank
            erase_line(1)

    def snapshot() -> tuple[str, ...]:
        return tuple("".join(line).rstrip() for line in screen)

    index = 0
    while index < len(raw):
        char = raw[index]
        if char == "\x1b" and index + 1 < len(raw):
            next_char = raw[index + 1]
            if next_char == "]":
                end = index + 2
                while end < len(raw) and raw[end] not in "\x07\x1b":
                    end += 1
                index = end + 2 if end < len(raw) and raw[end] == "\x1b" and end + 1 < len(raw) else end + 1
                continue
            if next_char != "[":
                index += 2
                continue
            end = index + 2
            while end < len(raw) and not ("@" <= raw[end] <= "~"):
                end += 1
            if end == len(raw):
                break
            params, command = raw[index + 2 : end], raw[end]
            private = params.startswith("?")
            # CSI private/intermediate prefixes (for example `>4` from Kitty keyboard
            # negotiation) are terminal controls, not numeric cursor parameters. Ignore
            # them instead of crashing the real PTY receipt parser.
            numeric_params = params.lstrip("?")
            if numeric_params.startswith((">", "<", "!")):
                index = end + 1
                continue
            values = [int(value) if value else 0 for value in numeric_params.split(";")]
            value = values[0] if values else 0
            count = value or 1
            if private and value == 1049 and command == "h":
                normal = [line.copy() for line in screen]
                screen = [blank.copy() for _ in range(rows)]
                row = column = 0
            elif private and value == 1049 and command == "l":
                last_alternate = [line.copy() for line in screen]
                frames.append(snapshot())
                screen = [line.copy() for line in normal]
                row = column = 0
            elif private and value == 2026 and command == "l":
                frames.append(snapshot())
            elif command in "Hf":
                row = min(rows - 1, max(0, (values[0] if values else 1) - 1))
                column = min(columns - 1, max(0, (values[1] if len(values) > 1 else 1) - 1))
            elif command == "A":
                row = max(0, row - count)
            elif command in "B e":
                row = min(rows - 1, row + count)
            elif command in "C a":
                column = min(columns - 1, column + count)
            elif command == "D":
                column = max(0, column - count)
            elif command in "G`":
                column = min(columns - 1, max(0, count - 1))
            elif command == "d":
                row = min(rows - 1, max(0, count - 1))
            elif command == "J":
                erase_screen(value)
            elif command == "K":
                erase_line(value)
            elif command == "s":
                saved = (row, column)
            elif command == "u":
                row, column = saved
            index = end + 1
            continue
        if char == "\r":
            column = 0
        elif char == "\n":
            row = min(rows - 1, row + 1)
        elif char == "\b":
            column = max(0, column - 1)
        elif char >= " ":
            screen[row][column] = char
            if column < columns - 1:
                column += 1
        index += 1
    if not frames:
        frames.append(tuple("".join(line).rstrip() for line in (last_alternate or screen)))
    return tuple(frames)


def terminal_snapshot(raw: str, rows: int, columns: int) -> tuple[str, ...]:
    """Return the final bounded alternate-screen frame from the Ink terminal stream."""
    return terminal_frames(raw, rows, columns)[-1]


def narrow_result(
    milestone_id: str,
    run: PtyRun,
    rows: int,
    columns: int,
    prompt: str,
    overlay: str,
    overlay_controls_and_status: tuple[str, ...],
    controls_and_status: tuple[str, ...],
) -> Result:
    """Require the final frame and transient overlay to be legible within a fixed terminal width."""
    frames = ("\n".join(frame) for frame in terminal_frames(run.terminal_output, rows, columns))
    bounded_frames = [frame for frame in frames if all("\x1b" not in line and len(line) <= columns for line in frame.splitlines())]
    usable = any(prompt in frame and all(value in frame for value in controls_and_status) for frame in bounded_frames)
    overlay_usable = any(
        overlay.lower() in frame.lower() and all(value in frame for value in overlay_controls_and_status)
        for frame in bounded_frames
    )
    if run.exit_code == 0 and usable and overlay_usable:
        return Result(milestone_id, "pass", f"{columns}-column prompt, overlay, controls, and status are legible")
    return Result(milestone_id, "fail", f"{columns}-column final frame is incomplete or incoherent")


def wait_for_path(path: Path, timeout: float = 5.0) -> None:
    deadline = time.monotonic() + timeout
    while not path.is_file() and time.monotonic() < deadline:
        time.sleep(0.02)
    if not path.is_file():
        raise RuntimeError(f"timed out waiting for {path.name}")


def signal_probe_command(pid_path: Path, command: list[str]) -> list[str]:
    """Report and then exec the real Node child; this shim never forwards or synthesizes a signal."""
    return [
        "/bin/sh",
        "-c",
        'printf "%s\\n" "$$" > "$1"; shift; exec "$@"',
        "omega-tui-signal-probe",
        str(pid_path),
        *command,
    ]


def child_terminated(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return True
    except PermissionError:
        return False
    return False


def signal_probe(
    root: Path,
    platform: Platform,
    recording: Path,
    node: str,
    signal_value: signal.Signals,
    milestone_id: str,
) -> Result:
    """Signal the actual TUI child and retain the terminal bytes that prove alternate-screen restoration."""
    recording.parent.mkdir(parents=True, exist_ok=True)
    pid_path = recording.with_suffix(".pid")
    pid_path.unlink(missing_ok=True)
    command = signal_probe_command(
        pid_path,
        cli_command(node, root, "chat", "--tui", "--demo", "--fullscreen"),
    )
    master, slave = pty.openpty()
    set_winsize(master, 30, 110)
    process = subprocess.Popen(
        script_argv(platform, recording, command),
        stdin=slave,
        stdout=slave,
        stderr=subprocess.PIPE,
        start_new_session=True,
        close_fds=True,
    )
    os.close(slave)
    captured = bytearray()
    stop_reader = threading.Event()

    def drain() -> None:
        while not stop_reader.is_set():
            try:
                chunk = os.read(master, 4096)
            except OSError:
                return
            if not chunk:
                return
            captured.extend(chunk)

    reader = threading.Thread(target=drain, daemon=True)
    reader.start()
    child_pid: int | None = None
    wrapper_exited = False
    try:
        wait_for_path(pid_path)
        child_pid = int(pid_path.read_text(encoding="utf-8").strip())
        # The alternate-screen write happens immediately before lifecycle signal handlers are installed.
        # Wait for Ink to close its first synchronized-output frame too. Signalling during an in-progress
        # non-blocking stdout write can terminate before the queued restore sequence reaches the PTY.
        deadline = time.monotonic() + 5.0
        while (
            (b"\x1b[?1049h" not in captured or b"\x1b[?2026l" not in captured)
            and time.monotonic() < deadline
        ):
            time.sleep(0.02)
        if b"\x1b[?1049h" not in captured or b"\x1b[?2026l" not in captured:
            raise RuntimeError("fullscreen TUI never completed its first synchronized frame")
        os.kill(child_pid, signal_value)
        process.wait(timeout=5)
        wrapper_exited = True
    except (OSError, ValueError, RuntimeError, subprocess.TimeoutExpired):
        pass
    finally:
        if not wrapper_exited:
            terminate_process_group(process)
        # A terminal capture, rather than script(1)'s partial log after forced shutdown, is the receipt.
        time.sleep(0.1)
        stop_reader.set()
        try:
            os.close(master)
        except OSError:
            pass
        reader.join(timeout=1)
    raw = bytes(captured)
    recording.write_bytes(raw)
    if process.stderr is not None:
        stderr_bytes = process.stderr.read()
        process.stderr.close()
    else:
        stderr_bytes = b""
    stderr = stderr_bytes.decode("utf-8", "replace")
    restored = b"\x1b[?1049h" in raw and b"\x1b[?1049l" in raw
    terminated = child_pid is not None and child_terminated(child_pid)
    if wrapper_exited and terminated and restored and not stderr:
        return Result(milestone_id, "pass", "alternate screen restored; direct child terminated")
    return Result(milestone_id, "fail", "alternate screen restoration or direct child termination was not observed")


def real_provider_args(root: Path, node: str | None = None) -> list[str] | None:
    """Return the alpha-proof provider invocation, or None when the opt-in is disabled."""
    if os.environ.get("TUI_E2E_REAL_PROVIDER") != "1":
        return None
    backend = os.environ.get("TUI_E2E_REAL_PROVIDER_BACKEND", "").strip()
    model = os.environ.get("TUI_E2E_REAL_PROVIDER_MODEL", "").strip()
    if backend != RELEASE_BACKEND or model != RELEASE_MODEL:
        raise RuntimeError(
            "the alpha provider proof requires OpenAI OAuth with "
            f"{RELEASE_MODEL}"
        )
    # main() resolves and passes the exact executable once. The fallback keeps this
    # argument-validation helper usable in isolated tests with no PATH.
    # Intentionally do not pass --no-onboarding. This provider-backed journey starts in a fresh
    # workspace and proves that an explicit backend/model route reaches chat without a setup overlay.
    args = cli_command(
        node or shutil.which("node") or "node", root, "chat", "--tui", "--fullscreen",
        "--backend", backend,
    )
    if model:
        args.extend(["--model", model])
    # The PTY receipt requires alpha parity. Alpha parity requires the executed-spec verifier,
    # which in chat is available only through a disposable hard-isolated sandbox.
    args.extend([
        "--solo",
        "--session", "tui-real-provider-session",
        "--project", "tui-real-provider-project",
    ])
    return args


def real_provider_actions() -> list[InputAction]:
    """Dismiss the trust prompt with Esc (run reduced), submit one harmless prompt, then exit."""
    return [
        InputAction(4.0, "write", b"\x1b"),
        InputAction(1.0, "write", b"Return the uppercase form of omega_oauth_tui_ok and no other text."),
        InputAction(0.1, "write", b"\r"),
        InputAction(60, "write", b"/exit"),
        InputAction(0.1, "write", b"\r"),
    ]


def unique_json_object(pairs: list[tuple[str, object]]) -> dict[str, object]:
    """Reject duplicate fields that JSON.stringify cannot emit."""
    value: dict[str, object] = {}
    for key, item in pairs:
        if key in value:
            raise ValueError("duplicate release runtime evidence field")
        value[key] = item
    return value


_CANONICAL_RELEASE_RUNTIME_ADAPTER = r"""
import { pathToFileURL } from "node:url";

const source = process.argv[1];
const inputChunks = [];
for await (const chunk of process.stdin) inputChunks.push(Buffer.from(chunk));
const input = JSON.parse(Buffer.concat(inputChunks).toString("utf8"));
const contract = await import(pathToFileURL(source).href);
const expectedRoute = {
  backend: "openai",
  provider: "openai",
  providerId: "gpt-5.6-terra",
  model: "gpt-5.6-terra",
  reasoningEffort: "xhigh",
  authMode: "oauth",
};
const config = input.config === null
  ? undefined
  : contract.validateTuiReleaseRuntimeConfigWitness(input.config, { expectedRoute });
const evidence = input.evidence === null
  ? undefined
  : contract.validateTuiReleaseRuntimeEvidence(input.evidence, {
      expectedRoute,
      origin: "live-runtime-produced",
    });
if (config !== undefined && evidence !== undefined) {
  const runtime = evidence.runtime;
  const evidenceConfiguration = {
    releaseGate: runtime.releaseGate,
    turns: runtime.turns,
    controller: runtime.controller,
    provider: runtime.provider,
    terminalTools: runtime.terminalTools,
  };
  if (contract.canonicalTuiReleaseRuntimeJson(config.runtime) !==
      contract.canonicalTuiReleaseRuntimeJson(evidenceConfiguration)) {
    throw new Error("pre-run configuration and post-run evidence do not bind the same runtime");
  }
}
const projectedConfig = config === undefined ? null : {
  oauthAccountBinding: config.runtime.provider.oauthAccountBinding,
};
const agentExecution = evidence === undefined
  ? null
  : evidence.agentParity !== undefined
    ? {
        kind: "verified-parity",
        receiptProtocol: evidence.agentParity.receiptProtocol,
        receiptFingerprint: evidence.agentParity.receiptFingerprint,
        attestationProtocol: null,
        attestationFingerprint: null,
        profileId: evidence.agentParity.profileId,
        compositionFingerprint: evidence.agentParity.compositionFingerprint,
        archiveSha256: evidence.agentParity.archiveSha256,
      }
    : {
        kind: "executed-unverified",
        receiptProtocol: null,
        receiptFingerprint: null,
        attestationProtocol: evidence.agentExecutionAttestation.protocol,
        attestationFingerprint: evidence.agentExecutionAttestation.executionFingerprint,
        profileId: evidence.agentExecutionAttestation.composition.profileId,
        compositionFingerprint: evidence.agentExecutionAttestation.composition.compositionFingerprint,
        archiveSha256: contract.sha256TuiReleaseRuntimeJson(evidence.agentExecutionAttestation),
      };
const projectedEvidence = evidence === undefined ? null : {
  agentExecution,
  providerOperationCount: evidence.runtime.providerOperations.operationCount,
  providerAttemptCount: evidence.runtime.providerOperations.attemptCount,
  providerReceiptHashes: evidence.runtime.providerOperations.attempts.map(
    (attempt) => attempt.directRuntimeReceiptSha256,
  ),
  terminalToolOperationCount: evidence.runtime.terminalToolOperations.operationCount,
  terminalToolReceiptHashes: evidence.runtime.terminalToolOperations.operations.map(
    (operation) => operation.directRuntimeReceiptSha256,
  ),
  observations: evidence.runtime.observations,
};
process.stdout.write(JSON.stringify({ config: projectedConfig, evidence: projectedEvidence }));
"""


def read_release_runtime_artifacts(
    root: Path,
    config_path: Path,
    evidence_path: Path,
) -> tuple[ReleaseRuntimeConfigEvidence, ReleaseRuntimeEvidence]:
    """Delegate every release-artifact schema decision to the shared JS contract."""
    config_observed = config_path.is_file()
    evidence_observed = evidence_path.is_file()
    try:
        config = (
            json.loads(config_path.read_text(encoding="utf-8"), object_pairs_hook=unique_json_object)
            if config_observed
            else None
        )
        evidence = (
            json.loads(evidence_path.read_text(encoding="utf-8"), object_pairs_hook=unique_json_object)
            if evidence_observed
            else None
        )
    except (OSError, UnicodeError, ValueError):
        config = None
        evidence = None
    finally:
        config_path.unlink(missing_ok=True)
        evidence_path.unlink(missing_ok=True)

    if not config_observed or not evidence_observed:
        return (
            ReleaseRuntimeConfigEvidence(proof_observed=config_observed),
            ReleaseRuntimeEvidence(proof_observed=evidence_observed),
        )
    source = root / "packages/cli/src/chat/tui/release-runtime-evidence.js"
    node = shutil.which("node")
    if not source.is_file() or node is None:
        return (
            ReleaseRuntimeConfigEvidence(proof_observed=True),
            ReleaseRuntimeEvidence(proof_observed=True),
        )
    try:
        completed = subprocess.run(
            [node, "--input-type=module", "-e", _CANONICAL_RELEASE_RUNTIME_ADAPTER, str(source)],
            input=json.dumps({"config": config, "evidence": evidence}),
            cwd=root,
            text=True,
            capture_output=True,
            timeout=10,
            check=True,
        )
        projection = json.loads(completed.stdout, object_pairs_hook=unique_json_object)
        config_projection = projection["config"]
        evidence_projection = projection["evidence"]
        observations = evidence_projection["observations"]
        if not isinstance(config_projection, dict) or not isinstance(evidence_projection, dict):
            raise ValueError("canonical release runtime adapter returned an invalid projection")
        if not isinstance(observations, dict):
            raise ValueError("canonical release runtime adapter omitted final observations")
        agent_execution = evidence_projection.get("agentExecution")
        if not isinstance(agent_execution, dict):
            raise ValueError("canonical release runtime adapter omitted agent execution evidence")
        execution_kind = agent_execution.get("kind")
        if execution_kind not in ("verified-parity", "executed-unverified"):
            raise ValueError("canonical release runtime adapter returned an unknown execution kind")
        config_evidence = ReleaseRuntimeConfigEvidence(
            proof_observed=True,
            proof_matched=True,
            oauth_account_binding=config_projection.get("oauthAccountBinding"),
        )
        runtime_evidence = ReleaseRuntimeEvidence(
            proof_observed=True,
            proof_matched=True,
            execution_kind=execution_kind,
            receipt_protocol=agent_execution.get("receiptProtocol"),
            receipt_fingerprint=agent_execution.get("receiptFingerprint"),
            attestation_protocol=agent_execution.get("attestationProtocol"),
            attestation_fingerprint=agent_execution.get("attestationFingerprint"),
            profile_id=agent_execution.get("profileId"),
            composition_fingerprint=agent_execution.get("compositionFingerprint"),
            archive_sha256=agent_execution.get("archiveSha256"),
            provider_operation_count=evidence_projection.get("providerOperationCount", 0),
            provider_attempt_count=evidence_projection.get("providerAttemptCount", 0),
            provider_receipt_hashes=tuple(evidence_projection.get("providerReceiptHashes", [])),
            terminal_tool_operation_count=evidence_projection.get("terminalToolOperationCount", 0),
            terminal_tool_receipt_hashes=tuple(evidence_projection.get("terminalToolReceiptHashes", [])),
            completed_model_turns=observations.get("completedModelTurns"),
            max_completed_model_turn_index=observations.get("maxCompletedModelTurnIndex"),
            completed_tool_operations=observations.get("completedToolOperations"),
            max_completed_tool_duration_ms=observations.get("maxCompletedToolDurationMs"),
            completed_terminal_tool_operations=observations.get("completedTerminalToolOperations"),
            max_completed_terminal_tool_duration_ms=observations.get("maxCompletedTerminalToolDurationMs"),
            max_completed_provider_operation_duration_ms=observations.get(
                "maxCompletedProviderOperationDurationMs"
            ),
        )
        return config_evidence, runtime_evidence
    except (OSError, subprocess.SubprocessError, TypeError, ValueError, KeyError):
        return (
            ReleaseRuntimeConfigEvidence(proof_observed=True),
            ReleaseRuntimeEvidence(proof_observed=True),
        )


def real_provider_isolation_environment(output_dir: Path) -> dict[str, str]:
    """Build the hard-isolation environment required by the alpha proof contract."""
    environment = dict(os.environ)
    environment[REAL_PROVIDER_RELEASE_GATE_ENV] = "1"
    environment[REAL_PROVIDER_LLM_TIMEOUT_ENV] = "0"
    environment[REAL_PROVIDER_MAX_TURNS_ENV] = "unbounded"
    environment[REAL_PROVIDER_TOOL_TIMEOUT_ENV] = "0"
    environment[REAL_PROVIDER_HARD_ISOLATION_ENV] = "1"
    environment.setdefault(REAL_PROVIDER_ALLOWED_TOOLS_ENV, REAL_PROVIDER_DEFAULT_ALLOWED_TOOLS)
    environment.setdefault(REAL_PROVIDER_BROWSER_ORIGINS_ENV, "[]")
    environment.setdefault(REAL_PROVIDER_SANDBOX_ENV, "{}")
    environment[REAL_PROVIDER_ISOLATION_RECEIPT_ENV] = str(
        (output_dir / REAL_PROVIDER_ISOLATION_FILE).resolve()
    )
    environment[REAL_PROVIDER_RUNTIME_CONFIG_WITNESS_ENV] = str(
        (output_dir / REAL_PROVIDER_RUNTIME_CONFIG_WITNESS_FILE).resolve()
    )
    return environment


def real_provider_isolation_preflight(environment: dict[str, str]) -> str | None:
    """Return a public preflight failure before a real model request can start."""
    if (
        environment.get(REAL_PROVIDER_RELEASE_GATE_ENV) != "1"
        or environment.get(REAL_PROVIDER_LLM_TIMEOUT_ENV) != "0"
        or environment.get(REAL_PROVIDER_MAX_TURNS_ENV) != "unbounded"
        or environment.get(REAL_PROVIDER_TOOL_TIMEOUT_ENV) != "0"
    ):
        return "the alpha provider proof requires the exact unbounded Terminal-Bench release contract"
    image = environment.get(REAL_PROVIDER_SANDBOX_IMAGE_ENV, "").strip()
    if not image:
        return f"{REAL_PROVIDER_SANDBOX_IMAGE_ENV} is required for alpha parity proof"
    try:
        allowed_tools = json.loads(environment[REAL_PROVIDER_ALLOWED_TOOLS_ENV])
        browser_origins = json.loads(environment[REAL_PROVIDER_BROWSER_ORIGINS_ENV])
        sandbox_env = json.loads(environment[REAL_PROVIDER_SANDBOX_ENV])
    except (KeyError, TypeError, ValueError):
        return "real-provider hard-isolation settings must be valid JSON"
    if not isinstance(allowed_tools, list) or not allowed_tools or any(not isinstance(tool, str) or not tool for tool in allowed_tools):
        return f"{REAL_PROVIDER_ALLOWED_TOOLS_ENV} must be a non-empty JSON string array"
    if not isinstance(browser_origins, list) or any(not isinstance(origin, str) for origin in browser_origins):
        return f"{REAL_PROVIDER_BROWSER_ORIGINS_ENV} must be a JSON string array"
    if not isinstance(sandbox_env, dict) or any(
        not isinstance(name, str) or not isinstance(value, str)
        for name, value in sandbox_env.items()
    ):
        return f"{REAL_PROVIDER_SANDBOX_ENV} must be a JSON string object"
    docker = environment.get(REAL_PROVIDER_DOCKER_BIN_ENV, "").strip()
    expected_docker_sha256 = environment.get(REAL_PROVIDER_DOCKER_BIN_SHA256_ENV, "").strip()
    docker_path = Path(docker)
    if (
        not docker_path.is_absolute()
        or docker_path.is_symlink()
        or not docker_path.is_file()
        or SHA256_PATTERN.fullmatch(expected_docker_sha256) is None
    ):
        return "a gate-pinned absolute Docker executable and SHA-256 are required for alpha parity proof"
    try:
        actual_docker_sha256 = hashlib.sha256(docker_path.read_bytes()).hexdigest()
    except OSError:
        return "unable to inspect the gate-pinned Docker executable"
    if actual_docker_sha256 != expected_docker_sha256:
        return "the gate-pinned Docker executable hash does not match"
    try:
        inspection = subprocess.run(
            [str(docker_path), "image", "inspect", image],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=10,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return "unable to inspect the hard-isolation Docker image"
    if inspection.returncode != 0:
        return "the hard-isolation Docker image is unavailable"
    return None


def read_hard_isolation_evidence(path: Path, image: str) -> HardIsolationEvidence:
    """Validate the host-written receipt that proves the selected alpha execution boundary."""
    observed = path.is_file()
    try:
        value = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique_json_object) if observed else None
    except (OSError, UnicodeError, ValueError):
        value = None
    finally:
        path.unlink(missing_ok=True)
    matched = isinstance(value, dict) and all((
        value.get("kind") == "omega-tui-sim-hard-isolation/v1",
        value.get("commandIsolation") == "docker",
        value.get("image") == image,
        value.get("network") == "none",
        value.get("inheritedHostEnvironment") is False,
        value.get("extraReadRoots") is False,
        value.get("mcpServers") is False,
        value.get("solo") is True,
        value.get("sharedBrain") is False,
        value.get("sharedBrainDirectoryAuthorized") is False,
        value.get("sessionId") == "tui-real-provider-session",
        value.get("projectId") == "tui-real-provider-project",
    ))
    return HardIsolationEvidence(proof_observed=observed, proof_matched=matched)


def run_real_provider_scenario(
    root: Path,
    platform: Platform,
    output_dir: Path,
    node: str,
) -> dict[str, object]:
    """Optional provider probe. Authentication stays entirely in inherited environment/secure storage."""
    args = real_provider_args(root, node)
    path = output_dir / "real-provider.json"
    recording = output_dir / "real-provider.raw"
    runtime_evidence_path = (output_dir / REAL_PROVIDER_RUNTIME_EVIDENCE_FILE).resolve()
    isolation_path = (output_dir / REAL_PROVIDER_ISOLATION_FILE).resolve()
    runtime_config_path = (output_dir / REAL_PROVIDER_RUNTIME_CONFIG_WITNESS_FILE).resolve()
    if args is None:
        recording.unlink(missing_ok=True)
        runtime_evidence_path.unlink(missing_ok=True)
        isolation_path.unlink(missing_ok=True)
        runtime_config_path.unlink(missing_ok=True)
        result: dict[str, object] = {"enabled": False, "status": "skipped"}
        path.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
        return result
    runtime_evidence_path.unlink(missing_ok=True)
    isolation_path.unlink(missing_ok=True)
    runtime_config_path.unlink(missing_ok=True)
    response_observed = False
    clean_exit = False
    onboarding_absent = False
    environment = real_provider_isolation_environment(output_dir)
    environment["OMEGA_CHAT_LIVE"] = "1"
    environment[REAL_PROVIDER_RUNTIME_EVIDENCE_ENV] = str(runtime_evidence_path)
    preflight_failure = real_provider_isolation_preflight(environment)
    if preflight_failure is not None:
        result = {
            "enabled": True,
            "status": "fail",
            "responseObserved": False,
            "onboardingAbsent": False,
            "cleanExit": False,
            "releaseRuntimeConfig": ReleaseRuntimeConfigEvidence().public_json(),
            "hardIsolation": HardIsolationEvidence().public_json(),
            "releaseRuntimeEvidence": ReleaseRuntimeEvidence().public_json(),
            "runtimeCapsApplied": False,
            "processSafetyTimeoutSeconds": 90,
            "preflightFailure": preflight_failure,
        }
        path.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
        return result
    try:
        # A fresh workspace guarantees that the first action exercises the trust prompt. Reusing
        # the checkout could leave it pre-trusted and type the trust key into the chat composer.
        with tempfile.TemporaryDirectory(prefix="omega-tui-real-", dir="/tmp") as workspace:
            run = run_under_script(
                platform=platform,
                recording=recording,
                command=[*args, "--workspace", workspace],
                actions=real_provider_actions(),
                env=environment,
                timeout=90,
            )
        terminal_output = clean_stream(run.terminal_output)
        response_observed = REAL_PROVIDER_EXPECTED_RESPONSE in terminal_output
        onboarding_absent = not any(
            marker in terminal_output.lower()
            for marker in ("quick setup", "complete setup", "look around first")
        )
        clean_exit = run.exit_code == 0
    except RuntimeError:
        # The model may have answered before the PTY safety reaper stopped a TUI that failed to
        # honor `/exit`. Preserve that fact without turning the overall UI probe into a pass.
        if recording.exists():
            terminal_output = clean_stream(recording.read_text(encoding="utf-8", errors="replace"))
            response_observed = REAL_PROVIDER_EXPECTED_RESPONSE in terminal_output
            onboarding_absent = not any(
                marker in terminal_output.lower()
                for marker in ("quick setup", "complete setup", "look around first")
            )
    runtime_config, runtime_evidence = read_release_runtime_artifacts(
        root,
        runtime_config_path,
        runtime_evidence_path,
    )
    hard_isolation = read_hard_isolation_evidence(
        isolation_path,
        environment.get(REAL_PROVIDER_SANDBOX_IMAGE_ENV, "").strip(),
    )
    recording.unlink(missing_ok=True)
    status = "pass" if (
        clean_exit
        and response_observed
        and onboarding_absent
        and runtime_config.proof_matched
        and hard_isolation.proof_matched
        and runtime_evidence.proof_matched
    ) else "fail"
    # Persist only canonical public ids, a SHA-256 fingerprint, booleans, and fixed counts.
    result = {
        "enabled": True,
        "status": status,
        "responseObserved": response_observed,
        "onboardingAbsent": onboarding_absent,
        "cleanExit": clean_exit,
        "releaseRuntimeConfig": runtime_config.public_json(),
        "hardIsolation": hard_isolation.public_json(),
        "releaseRuntimeEvidence": runtime_evidence.public_json(),
        "runtimeCapsApplied": False,
        "processSafetyTimeoutSeconds": 90,
    }
    path.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    return result


def fixture_result(milestone_id: str, receipt: FixtureReceipt, observation: str) -> Result:
    return Result(milestone_id, "pass" if receipt.milestones()[observation] else "fail")


def managed_feedback_result(milestone_id: str, raw: str, receipt: FixtureReceipt, *needles: str) -> Result:
    visible = all(needle.lower() in raw.lower() for needle in needles)
    return Result(milestone_id, "pass" if visible and receipt.milestones()["references"] else "fail")


def managed_session_resume_result(run: PtyRun, raw: str, receipt: FixtureReceipt) -> Result:
    clean = raw.lower()
    visible = all(needle in clean for needle in (
        "resume a session",
        "managed fixture task",
        "resumed session fixture-",
    ))
    passed = run.exit_code == 0 and visible and receipt.milestones()["session-resume"]
    return Result("session.resume", "pass" if passed else "fail", "second-process /sessions selection")


def journey_transcript_results(primary_raw: str) -> list[Result]:
    """Validate primary journey transcript milestones only in the primary recording."""
    return validate_stream(primary_raw, TRANSCRIPT_MILESTONES)


def isolated_journey_environment(omega_home: Path) -> dict[str, str]:
    """Isolate durable TUI state while retaining the invoking process's normal runtime environment."""
    environment = dict(os.environ)
    environment["OMEGA_HOME"] = str(omega_home.resolve())
    environment.pop(REAL_PROVIDER_RUNTIME_EVIDENCE_ENV, None)
    return environment


def managed_environment(daemon: FixtureDaemon, omega_home: Path) -> dict[str, str]:
    """The explicit fixture bearer is inherited by the child only, never argv or a receipt."""
    environment = isolated_journey_environment(omega_home)
    for name in ("OMEGA_DAEMON_API_KEY", "OMEGA_MANAGED_API_KEY", "OMEGA_API_KEY", "OMEGA_SERVER_API_KEY"):
        environment.pop(name, None)
    environment.pop("OMEGA_MANAGED_ACCOUNT_BEARER", None)
    environment["OMEGA_DAEMON_URL"] = daemon.url
    environment["OMEGA_MANAGED_BEARER"] = DUMMY_BEARER
    return environment


def journey_results(root: Path, output_dir: Path, skip_build: bool, node: str) -> tuple[list[Result], FixtureReceipt, str]:
    reset_journey_output(output_dir)
    ensure_built(root, skip_build, node)
    platform = host_platform()
    recording = output_dir / "managed.raw"
    workspace = output_dir / "workspace"
    omega_home = output_dir / "omega-home"
    local_narrow_omega_home = output_dir / "omega-home-local-narrow"
    workspace.mkdir(parents=True, exist_ok=True)
    command = cli_command(node, root, "chat", "--tui", "--fullscreen", "--no-onboarding", "--workspace", str(workspace))
    with FixtureDaemon() as daemon:
        run = run_under_script(
            platform=platform,
            recording=recording,
            command=command,
            actions=managed_actions(),
            env=managed_environment(daemon, omega_home),
        )
        resume_run = run_under_script(
            platform=platform,
            recording=output_dir / "managed-resume.raw",
            command=command,
            actions=managed_resume_actions(),
            env=managed_environment(daemon, omega_home),
        )
        daemon_receipt = daemon.receipt()
    # Use short disposable paths: the scenarios exercise terminal width, not long-path rendering.
    # A second fixture keeps its request contract out of the primary managed-wire receipt.
    with tempfile.TemporaryDirectory(prefix="o40-", dir="/tmp") as narrow_workspace, FixtureDaemon() as daemon:
        managed_narrow = run_under_script(
            platform=platform,
            recording=output_dir / "managed-40.raw",
            command=cli_command(
                node, root, "chat", "--tui", "--fullscreen", "--no-onboarding", "--workspace", narrow_workspace
            ),
            actions=managed_narrow_actions(),
            env=managed_environment(daemon, omega_home),
            rows=20,
            columns=40,
        )
    with tempfile.TemporaryDirectory(prefix="o60-", dir="/tmp") as narrow_workspace:
        local_narrow = run_under_script(
            platform=platform,
            recording=output_dir / "local-60.raw",
            command=local_narrow_args(root, node, narrow_workspace),
            actions=local_narrow_actions(),
            # This is a layout/echo fixture, not a persistence continuation. Keep prior managed
            # input history from injecting returning-user hints into its bounded frame.
            env=isolated_journey_environment(local_narrow_omega_home),
            rows=22,
            columns=60,
        )
    primary_raw = recording.read_bytes().decode("utf-8", "replace")
    resume_raw = (output_dir / "managed-resume.raw").read_bytes().decode("utf-8", "replace")
    raw = primary_raw + resume_raw
    results = [
        Result("launch.install-smoke", "pass"),
        Result("pty.script-adapter", "pass" if run.exit_code == 0 else "fail", platform if run.exit_code == 0 else "child-exit-nonzero"),
        Result(
            "process-group.cleanup",
            "pass" if all(item.process_group_empty for item in (run, resume_run, managed_narrow, local_narrow)) else "fail",
            "all managed and local parent-PTY process groups are empty",
        ),
        Result("resize", "pass" if run.resized else "fail", "24x88"),
        *journey_transcript_results(primary_raw),
        narrow_result(
            "narrow.managed-40",
            managed_narrow,
            20,
            40,
            "type a task, or /help",
            "run reduced",
            ("esc decide later",),
            ("managed", "managed cancel confirmed"),
        ),
        narrow_result(
            "narrow.local-60",
            local_narrow,
            22,
            60,
            "type a task, or /help",
            "nothing running right now",
            ("echo ·", "%"),
            ("/help commands", "Echo: local narrow prompt"),
        ),
        managed_session_resume_result(resume_run, resume_raw, daemon_receipt),
        fixture_result("local-daemon.connection-loss", daemon_receipt, "connection-loss"),
        fixture_result("local-daemon.cursor-resume", daemon_receipt, "cursor-resume"),
        fixture_result("local-daemon.no-duplicates", daemon_receipt, "no-duplicates"),
        fixture_result("managed.wire", daemon_receipt, "managed-wire"),
        managed_feedback_result("task-tree.feedback", primary_raw, daemon_receipt, "task tree", "evidence"),
        managed_feedback_result("browser.artifact-links", primary_raw, daemon_receipt, "browser", "fixture-report.txt"),
        Result("auth.masked", "pass" if daemon_receipt.milestones()["authenticated"] and DUMMY_BEARER not in raw else "fail", "credential is inherited only"),
        Result("error.redaction", "pass" if DUMMY_BEARER not in redact(raw, (DUMMY_BEARER,)) else "fail", "receipt redacts credential-shaped values"),
        signal_probe(root, platform, output_dir / "sigterm.raw", node, signal.SIGTERM, "sigterm.alt-screen"),
        signal_probe(root, platform, output_dir / "sighup.raw", node, signal.SIGHUP, "sighup.alt-screen"),
        Result("parent-loss.alt-screen", "unsupported", "terminal-parent loss cannot be induced without killing the PTY harness"),
    ]
    return results, daemon_receipt, raw


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=Path(os.environ.get("TUI_E2E_OUT_DIR", "/tmp/omega-tui-e2e")))
    parser.add_argument("--skip-build", action="store_true")
    args = parser.parse_args(argv)
    root = resolve_repo_root()
    node = resolve_node_executable()
    args.out.mkdir(parents=True, exist_ok=True)
    results, daemon_receipt, raw = journey_results(root, args.out, args.skip_build, node)
    real_provider = run_real_provider_scenario(root, host_platform(), args.out, node)
    if len(results) != MILESTONE_COUNT:
        raise AssertionError(f"receipt must contain exactly {MILESTONE_COUNT} milestones, found {len(results)}")
    report = receipt(results, raw)
    report["platform"] = host_platform()
    report["recording"] = str(args.out / "managed.raw")
    report["recordings"] = [str(args.out / "managed.raw"), str(args.out / "managed-resume.raw")]
    report["fixture"] = receipt_json(daemon_receipt)
    report["unsupported"] = sum(result.status == "unsupported" for result in results)
    report_path = args.out / "receipt.json"
    report_path.write_text(json.dumps(report, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(report_path)
    real_provider_failed = real_provider.get("enabled") is True and real_provider.get("status") != "pass"
    return 1 if any(result.status == "fail" for result in results) or real_provider_failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
