#!/usr/bin/env python3
"""Run concurrent TUI journeys for several user personas, echo by default."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Iterable

from drive import (
    InputAction,
    PtyMilestoneTimeout,
    PtyProcessExited,
    PtyProcessTimeout,
    clean_stream,
    cli_command,
    ensure_built,
    host_platform,
    isolated_journey_environment,
    marker_in,
    resolve_node_executable,
    resolve_repo_root,
    run_under_script,
)

SCHEMA = "omega.tui-e2e.persona-soak.v1"
DEFAULT_WAVES = 3
DEFAULT_CONCURRENCY = 2
DEFAULT_TIMEOUT = 45.0
DEFAULT_ROWS = 24
DEFAULT_COLUMNS = 80
SUBMIT_DELAY = 0.1
LONG_INPUT_BYTES = 20 * 1024
BRACKETED_PASTE_START = b"\x1b[200~"
BRACKETED_PASTE_END = b"\x1b[201~"
CANCEL_MARKERS = ("interrupted", "cancelled work", "cancel confirmed")
TUI_ERROR_MARKERS = (
    "Message failed:",
    "Message stopped:",
    "was refused and did not run",
    "was declined",
    "✗ failed after",
)

USER_ROW = "▌ you"
ASSISTANT_ROW = "▌ omega"
FOLLOW_UP_PROMPT = "follow-up after Esc"

# The closing comment keeps a real model explaining rather than asking to run the code.
CODE_PASTE = "def greet(name):\n    return f'hello {name}'\n\nprint(greet('omega'))\n\n# What does this print? Explain it; do not run it."
UNICODE_PROMPT = "你好 🚀 مرحبا שלום"
LONG_INPUT = "long-input " + ("x" * (LONG_INPUT_BYTES - len("long-input ")))


@dataclass(frozen=True)
class Milestone:
    id: str
    markers: tuple[str, ...]
    unsupported_if_missing: bool = False


@dataclass(frozen=True)
class Persona:
    name: str
    rows: int
    columns: int
    actions: Callable[[], list[InputAction]]
    milestones: tuple[Milestone, ...]


@dataclass(frozen=True)
class ProcessRow:
    pid: int
    ppid: int
    rss_kb: int


def wait_for(
    marker: str,
    timeout: float = 30.0,
    metric: str | None = None,
    compact: bool = False,
    latest: bool = True,
) -> InputAction:
    """Wait on a committed frame, defaulting to the newest to avoid stale stateful matches."""
    return InputAction(0.0, "wait_for", marker.encode("utf-8"), timeout=timeout, latest=latest, metric=metric, compact=compact)


def write(value: str | bytes, delay: float = 0.0) -> InputAction:
    return InputAction(delay, "write", value if isinstance(value, bytes) else value.encode("utf-8"))


def submit() -> InputAction:
    """Keep Return in its own PTY write so Ink treats it as submit, not paste."""
    return write(b"\r", SUBMIT_DELAY)


def start_actions() -> list[InputAction]:
    return [wait_for("trust check"), write(b"\x1b"), wait_for("type a task")]


def finish_actions() -> list[InputAction]:
    return [wait_for("type a task"), write("/exit"), submit()]


def bracketed_paste(value: str) -> list[InputAction]:
    return [write(BRACKETED_PASTE_START), write(value), write(BRACKETED_PASTE_END)]


def coder_actions(response_marker: str = "Echo: def greet") -> list[InputAction]:
    return start_actions() + bracketed_paste(CODE_PASTE) + [submit(), wait_for(response_marker, timeout=60.0, metric="firstToken")] + finish_actions()


def non_coder_actions(response_marker: str = "Echo: Why is the sky blue?") -> list[InputAction]:
    prompt = "Why is the sky blue?"
    return (
        start_actions()
        + [write(prompt), submit(), wait_for(response_marker, timeout=60.0, metric="firstToken"), write("/help"), submit(), wait_for("commands")]
        + finish_actions()
    )


def slash_heavy_actions() -> list[InputAction]:
    return (
        start_actions()
        + [
            write("/model"),
            submit(),
            wait_for("select"),
            write(b"\x1b"),
            wait_for("type a task"),
            write("/cost"),
            submit(),
            wait_for("session:"),
            wait_for("type a task"),
            write("/status --json"),
            submit(),
            # The JSON hard-wraps at the terminal edge, splitting this key on some layouts.
            wait_for("credentialStoreInspected", compact=True),
        ]
        + finish_actions()
    )


def unicode_actions(response_marker: str = "Echo: 你好") -> list[InputAction]:
    return start_actions() + [write(UNICODE_PROMPT), submit(), wait_for(response_marker, timeout=60.0, metric="firstToken")] + finish_actions()


def narrow_actions(response_marker: str = "Echo: narrow question") -> list[InputAction]:
    prompt = "narrow question"
    return start_actions() + [write(prompt), submit(), wait_for(response_marker, timeout=60.0, metric="firstToken")] + finish_actions()


def interrupter_actions(response_marker: str = "Echo: follow-up after Esc") -> list[InputAction]:
    return (
        start_actions()
        + [
            write("interrupt me"),
            submit(),
            write(b"\x1b"),
            wait_for("type a task"),
            write(FOLLOW_UP_PROMPT, delay=0.3),
            submit(),
            wait_for(response_marker, timeout=60.0, metric="firstToken"),
        ]
        + finish_actions()
    )


def burst_typist_actions(response_marker: str = "Echo: burst typist prompt") -> list[InputAction]:
    prompt = "burst typist prompt"
    keystrokes = [write(character) for character in prompt]
    return start_actions() + keystrokes + [submit(), wait_for(response_marker, timeout=60.0, metric="firstToken")] + finish_actions()


def long_input_actions() -> list[InputAction]:
    # The echo of a 20 KB turn scrolls its first line out of the live frame, so wait for the turn to settle instead.
    return start_actions() + bracketed_paste(LONG_INPUT) + [submit(), wait_for("done in", timeout=60.0)] + finish_actions()


PERSONAS: tuple[Persona, ...] = (
    Persona("coder", DEFAULT_ROWS, DEFAULT_COLUMNS, coder_actions, (Milestone("coder.response", ("Echo: def greet",)),)),
    Persona(
        "non-coder",
        DEFAULT_ROWS,
        DEFAULT_COLUMNS,
        non_coder_actions,
        (Milestone("non-coder.answer", ("Echo: Why is the sky blue?",)), Milestone("non-coder.help", ("commands",))),
    ),
    Persona(
        "slash-heavy",
        DEFAULT_ROWS,
        DEFAULT_COLUMNS,
        slash_heavy_actions,
        (
            Milestone("slash-heavy.picker", ("select",)),
            Milestone("slash-heavy.cost", ("session:",)),
            Milestone("slash-heavy.status", ("credentialStoreInspected",)),
        ),
    ),
    Persona("unicode", DEFAULT_ROWS, DEFAULT_COLUMNS, unicode_actions, (Milestone("unicode.response", ("Echo: 你好",)),)),
    Persona("narrow", 20, 40, narrow_actions, (Milestone("narrow.response", ("Echo: narrow question",)),)),
    Persona(
        "interrupter",
        DEFAULT_ROWS,
        DEFAULT_COLUMNS,
        interrupter_actions,
        (
            Milestone("interrupter.first-response", ("Echo: interrupt me",), unsupported_if_missing=True),
            Milestone("interrupter.cancel", CANCEL_MARKERS, unsupported_if_missing=True),
            Milestone("interrupter.follow-up", ("Echo: follow-up after Esc",)),
        ),
    ),
    Persona("burst-typist", DEFAULT_ROWS, DEFAULT_COLUMNS, burst_typist_actions, (Milestone("burst-typist.response", ("Echo: burst typist prompt",)),)),
    Persona("long-input", DEFAULT_ROWS, DEFAULT_COLUMNS, long_input_actions, (Milestone("long-input.response", ("sent in full", "done in")),)),
)


@dataclass
class ProcessTreeSampler:
    """Sample the TUI process and all descendants using portable ps columns."""

    pid_file: Path
    interval: float = 0.1

    def __post_init__(self) -> None:
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self.peak_rss_kb = 0
        self.samples = 0

    @staticmethod
    def parse_ps(output: str) -> tuple[ProcessRow, ...]:
        rows: list[ProcessRow] = []
        for line in output.splitlines():
            fields = line.split()
            if len(fields) < 3:
                continue
            try:
                rows.append(ProcessRow(int(fields[0]), int(fields[1]), int(fields[2])))
            except ValueError:
                continue
        return tuple(rows)

    @staticmethod
    def tree_rss_kb(root_pid: int, rows: Iterable[ProcessRow]) -> int:
        rows = tuple(rows)
        by_parent: dict[int, list[ProcessRow]] = {}
        for row in rows:
            by_parent.setdefault(row.ppid, []).append(row)
        total = 0
        pending = [root_pid]
        seen: set[int] = set()
        while pending:
            pid = pending.pop()
            if pid in seen:
                continue
            seen.add(pid)
            for row in by_parent.get(pid, ()):
                if row.pid == pid:
                    continue
                pending.append(row.pid)
            total += next((row.rss_kb for row in rows if row.pid == pid), 0)
        return total

    def sample_once(self) -> int:
        try:
            pid = int(self.pid_file.read_text(encoding="ascii").strip())
            result = subprocess.run(
                ["ps", "-axo", "pid=,ppid=,rss="],
                check=False,
                capture_output=True,
                text=True,
            )
            rss = self.tree_rss_kb(pid, self.parse_ps(result.stdout))
        except (OSError, ValueError, UnicodeError):
            return self.peak_rss_kb
        self.samples += 1
        self.peak_rss_kb = max(self.peak_rss_kb, rss)
        return rss

    def _run(self) -> None:
        while not self._stop.is_set():
            self.sample_once()
            self._stop.wait(self.interval)

    def start(self) -> None:
        self._thread = threading.Thread(target=self._run, name=f"rss-{self.pid_file.stem}", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=2.0)
        self.sample_once()


def tui_command(node: str, root: Path, workspace: str, backend: str = "echo", model: str | None = None) -> list[str]:
    """Build the chat command without inspecting or transforming the inherited environment."""
    if backend == "echo":
        command = cli_command(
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
        )
        if model is not None:
            command.extend(["--model", model])
        command.extend(["--workspace", workspace])
        return command
    command = cli_command(node, root, "chat", "--tui", "--fullscreen", "--no-onboarding")
    command.extend(["--backend", backend])
    if model is not None:
        command.extend(["--model", model])
    command.extend(["--workspace", workspace])
    return command


def persona_actions(persona: Persona, backend: str) -> list[InputAction]:
    """Keep echo's exact journey, replacing only response-specific waits for real backends."""
    actions = persona.actions()
    if backend == "echo":
        return actions
    model_actions: list[InputAction] = []
    for action in actions:
        marker = action.data.decode("utf-8", "replace") if action.kind == "wait_for" else ""
        if action.kind == "wait_for" and (marker.startswith("Echo:") or marker == "done in"):
            # A real answer's text is unknown and a narrow status line truncates "done in", so the turn is
            # timed until the composer is idle again. Waiting for the busy hint first keeps a frame drawn
            # before the prompt or the submit from passing as the settled turn.
            model_actions.append(wait_for("to interrupt", compact=True))
            model_actions.append(wait_for("type a task", timeout=120.0, metric="turnTime"))
        else:
            model_actions.append(action)
    return model_actions


def tracked_command(command: list[str], pid_file: Path) -> list[str]:
    """Exec the TUI after leaving a pid marker for the process-tree sampler."""
    return [
        "/bin/sh",
        "-c",
        'printf "%s\\n" "$$" > "$1"; shift; exec "$@"',
        "omega-tui-persona-soak",
        str(pid_file),
        *command,
    ]


def settled_after_user_row(clean: str, prompt: str | None, wide: bool) -> bool:
    """Whether a turn settled after its user row: "done in" on a wide status line, else the model's row."""
    pattern = re.escape(USER_ROW) + (r"\s+" + re.escape(prompt) if prompt else "")
    match = re.search(pattern, clean)
    if match is None:
        return False
    tail = clean[match.end():]
    return "done in" in tail if wide else ASSISTANT_ROW in tail


def classify_transcript(
    persona: Persona,
    raw: str,
    exit_code: int | None,
    backend: str = "echo",
) -> list[dict[str, str]]:
    clean = clean_stream(raw)
    searchable = clean.lower()
    results: list[dict[str, str]] = []
    for milestone in persona.milestones:
        response_milestone = any(
            suffix in milestone.id for suffix in (".response", ".answer", ".first-response", ".follow-up")
        )
        if backend != "echo" and response_milestone:
            # Later commands and /exit replace the final frame, so read the stream after the turn's user row;
            # a narrow status line truncates "done in", so there the model's row stands in for it.
            prompt = FOLLOW_UP_PROMPT if milestone.id.endswith(".follow-up") else None
            answered = settled_after_user_row(clean, prompt, wide=persona.columns >= DEFAULT_COLUMNS)
            present = answered and not any(marker.lower() in searchable for marker in TUI_ERROR_MARKERS)
            detail = "turn settled without an error or refusal card"
        else:
            present = all(marker_in(searchable, marker.lower(), compact=True) for marker in milestone.markers)
            detail = "response marker observed"
        if present:
            status = "pass"
        elif milestone.unsupported_if_missing:
            status = "unsupported"
            detail = "echo completed or was interrupted before this response marker"
        else:
            status = "fail"
            if backend != "echo" and response_milestone:
                detail = "turn did not settle, or an error/refusal card was observed"
            else:
                detail = "response marker missing"
        results.append({"id": milestone.id, "status": status, "detail": detail})
    results.append(
        {
            "id": "session.exit",
            "status": "pass" if exit_code == 0 else "fail",
            "detail": "clean TUI exit" if exit_code == 0 else f"exit code {exit_code}",
        }
    )
    return results


def run_session(
    *,
    root: Path,
    node: str,
    output_dir: Path,
    platform: str,
    wave: int,
    ordinal: int,
    persona: Persona,
    timeout: float,
    backend: str = "echo",
    model: str | None = None,
) -> dict[str, object]:
    session_id = f"wave-{wave:02d}-{persona.name}-{ordinal:02d}"
    recording = output_dir / f"{session_id}.raw"
    pid_file = output_dir / f"{session_id}.pid"
    omega_home = output_dir / f"{session_id}.omega-home"
    recording.unlink(missing_ok=True)
    pid_file.unlink(missing_ok=True)
    if omega_home.is_dir():
        shutil.rmtree(omega_home)
    started = time.monotonic()
    run = None
    exit_code: int | None = None
    error: str | None = None
    timed_out = False
    timing: dict[str, object] = {}
    sampler = ProcessTreeSampler(pid_file)
    try:
        with tempfile.TemporaryDirectory(prefix=f"omega-persona-{persona.name}-", dir="/tmp") as workspace:
            environment = isolated_journey_environment(omega_home)
            sampler.start()
            try:
                run = run_under_script(
                    platform=platform,
                    recording=recording,
                    command=tracked_command(tui_command(node, root, workspace, backend, model), pid_file),
                    actions=persona_actions(persona, backend),
                    env=environment,
                    timeout=timeout,
                    rows=persona.rows,
                    columns=persona.columns,
                    timing=timing,
                )
            except PtyMilestoneTimeout as exc:
                error = str(exc)
                timed_out = True
            except (PtyProcessExited, PtyProcessTimeout) as exc:
                error = str(exc)
                exit_code = exc.exit_code
                timed_out = isinstance(exc, PtyProcessTimeout)
            except (OSError, RuntimeError, ValueError) as exc:
                error = str(exc)
            finally:
                sampler.stop()
    finally:
        pid_file.unlink(missing_ok=True)
    raw = ""
    if recording.is_file():
        try:
            raw = recording.read_text(encoding="utf-8", errors="replace")
        except OSError as exc:
            error = error or str(exc)
    elif run is not None:
        raw = run.terminal_output
    if run is not None:
        exit_code = run.exit_code
    milestones = classify_transcript(persona, raw, exit_code, backend)
    if error is not None and all(item["status"] == "pass" for item in milestones):
        milestones.append({"id": "session.error", "status": "fail", "detail": error})
    return {
        "sessionId": session_id,
        "wave": wave,
        "persona": persona.name,
        "backend": backend,
        "model": model,
        "terminal": {"rows": persona.rows, "columns": persona.columns},
        "milestones": milestones,
        "timeout": timed_out,
        "exitCode": exit_code,
        "peakRssKb": sampler.peak_rss_kb,
        "rssSamples": sampler.samples,
        "firstTokenMs": timing.get("firstToken"),
        "turnTimeMs": timing.get("turnTime"),
        "durationMs": round((time.monotonic() - started) * 1000),
        "transcriptSha256": hashlib.sha256(clean_stream(raw).encode("utf-8")).hexdigest(),
        **({"error": error} if error is not None else {}),
    }


def load_average() -> list[float] | None:
    try:
        return [round(value, 2) for value in os.getloadavg()]
    except (AttributeError, OSError):
        return None


def session_failed(session: dict[str, object]) -> bool:
    if session["timeout"]:
        return True
    return any(item["status"] == "fail" for item in session["milestones"])


def wave_summary(wave: int, sessions: list[dict[str, object]], duration_ms: int, load: list[float] | None) -> dict[str, object]:
    by_backend: dict[str, dict[str, object]] = {}
    for session in sessions:
        backend = str(session.get("backend", "echo"))
        bucket = by_backend.setdefault(backend, {"sessions": 0, "passedSessions": 0, "failedSessions": 0, "peakRssKb": 0})
        bucket["sessions"] += 1
        bucket["passedSessions"] += int(not session_failed(session))
        bucket["failedSessions"] += int(session_failed(session))
        bucket["peakRssKb"] = max(int(bucket["peakRssKb"]), int(session["peakRssKb"]))
    return {
        "wave": wave,
        "sessions": len(sessions),
        "passedSessions": sum(not session_failed(session) for session in sessions),
        "failedSessions": sum(session_failed(session) for session in sessions),
        "timeouts": sum(bool(session["timeout"]) for session in sessions),
        "unsupportedMilestones": sum(
            item["status"] == "unsupported" for session in sessions for item in session["milestones"]
        ),
        "peakRssKb": max((int(session["peakRssKb"]) for session in sessions), default=0),
        "durationMs": duration_ms,
        "loadAverage": load,
        "byBackend": by_backend,
    }


def print_wave_summary(summary: dict[str, object]) -> None:
    print(
        "WAVE "
        f"wave={summary['wave']} sessions={summary['sessions']} "
        f"passed={summary['passedSessions']} failed={summary['failedSessions']} "
        f"timeouts={summary['timeouts']} unsupported={summary['unsupportedMilestones']} "
        f"duration_ms={summary['durationMs']} peak_rss_kb={summary['peakRssKb']} "
        f"load={summary['loadAverage']}",
        flush=True,
    )
    for backend, values in sorted(summary["byBackend"].items()):
        print(
            "WAVE_BACKEND "
            f"wave={summary['wave']} backend={backend} sessions={values['sessions']} "
            f"passed={values['passedSessions']} failed={values['failedSessions']} "
            f"peak_rss_kb={values['peakRssKb']}",
            flush=True,
        )


def run_soak(root: Path, node: str, output_dir: Path, waves: int, concurrency: int, timeout: float, backend: str = "echo", model: str | None = None, personas: tuple[str, ...] | None = None) -> tuple[dict[str, object], int]:
    platform = host_platform()
    selected = tuple(persona for persona in PERSONAS if personas is None or persona.name in personas)
    if not selected:
        raise ValueError("--personas did not select any known persona")
    all_sessions: list[dict[str, object]] = []
    summaries: list[dict[str, object]] = []
    started_at = time.time()
    for wave in range(1, waves + 1):
        wave_started = time.monotonic()
        jobs = [
            (persona, ordinal)
            for persona in selected
            for ordinal in range(1, concurrency + 1)
        ]
        with ThreadPoolExecutor(max_workers=len(jobs), thread_name_prefix=f"tui-wave-{wave}") as pool:
            futures = [
                pool.submit(
                    run_session,
                    root=root,
                    node=node,
                    output_dir=output_dir,
                    platform=platform,
                    wave=wave,
                    ordinal=ordinal,
                    persona=persona,
                    timeout=timeout,
                    backend=backend,
                    model=model,
                )
                for persona, ordinal in jobs
            ]
            sessions = [future.result() for future in futures]
        summary = wave_summary(wave, sessions, round((time.monotonic() - wave_started) * 1000), load_average())
        summaries.append(summary)
        all_sessions.extend(sessions)
        print_wave_summary(summary)
    report = {
        "schema": SCHEMA,
        "backend": backend,
        "model": model,
        "startedAt": started_at,
        "finishedAt": time.time(),
        "configuration": {
            "waves": waves,
            "personas": [persona.name for persona in selected],
            "concurrencyPerPersona": concurrency,
            "sessionsPerWave": len(selected) * concurrency,
            "timeoutSeconds": timeout,
            "platform": platform,
        },
        "waves": summaries,
        "sessions": all_sessions,
    }
    return report, 1 if any(session_failed(session) for session in all_sessions) else 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=Path(os.environ.get("TUI_E2E_PERSONA_OUT_DIR", "/tmp/omega-tui-persona-soak")))
    parser.add_argument("--waves", type=int, default=DEFAULT_WAVES)
    parser.add_argument("--concurrency", type=int, default=DEFAULT_CONCURRENCY)
    parser.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT)
    parser.add_argument("--personas", help="comma-separated persona names (default: all)")
    parser.add_argument("--backend", default="echo", help="chat backend (default: echo)")
    parser.add_argument("--model", help="model passed through to omega chat")
    parser.add_argument("--skip-build", action="store_true")
    args = parser.parse_args(argv)
    if args.waves < 1 or args.concurrency < 1 or args.timeout <= 0:
        parser.error("--waves, --concurrency, and --timeout must be positive")
    root = resolve_repo_root()
    node = resolve_node_executable()
    args.out.mkdir(parents=True, exist_ok=True)
    ensure_built(root, args.skip_build, node)
    personas = tuple(item.strip() for item in args.personas.split(",") if item.strip()) if args.personas else None
    known_personas = {persona.name for persona in PERSONAS}
    unknown = sorted(set(personas or ()) - known_personas)
    if unknown:
        parser.error(f"unknown persona(s): {', '.join(unknown)}")
    report, status = run_soak(root, node, args.out, args.waves, args.concurrency, args.timeout, args.backend, args.model, personas)
    receipt_path = args.out / "persona-soak.json"
    receipt_path.write_text(json.dumps(report, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(receipt_path)
    return status


if __name__ == "__main__":
    raise SystemExit(main())
