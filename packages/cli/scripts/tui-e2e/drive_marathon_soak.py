#!/usr/bin/env python3
"""Keep several chat TUIs alive for a long soak and record resource metrics."""
from __future__ import annotations

import argparse
import json
import math
import os
import shutil
import subprocess
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable

from drive import (
    InputAction,
    PtyMilestoneTimeout,
    PtyProcessExited,
    PtyProcessTimeout,
    cli_command,
    ensure_built,
    host_platform,
    isolated_journey_environment,
    resolve_node_executable,
    resolve_repo_root,
    run_under_script,
)
from drive_persona_soak import (
    BRACKETED_PASTE_END,
    BRACKETED_PASTE_START,
    CODE_PASTE,
    LONG_INPUT,
    SUBMIT_DELAY,
    start_actions,
    submit,
    tui_command,
    tracked_command,
    wait_for,
)

SCHEMA = "omega.tui-e2e.marathon-soak.v1"
DEFAULT_SESSIONS = 3
DEFAULT_INTERVAL_SECONDS = 60.0
DEFAULT_HOURS = 18.0
DEFAULT_SAMPLE_INTERVAL_SECONDS = 60.0
DEFAULT_WARMUP_SECONDS = 300.0
DEFAULT_RSS_GROWTH_KB_PER_HOUR = 256 * 1024
DEFAULT_SETTLE_TIMEOUT_SECONDS = 120.0
MIX = ("plain", "code", "cost", "status", "model")


@dataclass(frozen=True)
class MetricRow:
    pid: int
    ppid: int
    rss_kb: int
    cpu_percent: float


@dataclass(frozen=True)
class TreeMetrics:
    rss_kb: int
    cpu_percent: float


class JsonlWriter:
    """Append complete JSON objects even when several session threads share one file."""

    def __init__(self, path: Path) -> None:
        self.path = path
        self._lock = threading.Lock()

    def append(self, value: dict[str, object]) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        line = json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n"
        with self._lock:
            with self.path.open("a", encoding="utf-8") as output:
                output.write(line)
                output.flush()


class LatencyRecorder(dict[str, object]):
    """Keep every metric assignment made by drive.run_under_script, not only the last one."""

    def __init__(self) -> None:
        super().__init__()
        self.latencies_ms: list[int] = []
        self._lock = threading.Lock()

    def __setitem__(self, key: str, value: object) -> None:
        super().__setitem__(key, value)
        if key == "turnLatency" and isinstance(value, (int, float)):
            with self._lock:
                self.latencies_ms.append(round(float(value)))

    def snapshot(self) -> list[int]:
        with self._lock:
            return list(self.latencies_ms)


class ProcessTreeMetricsSampler:
    """Sample the TUI process and all descendants using portable ps columns."""

    def __init__(
        self,
        *,
        pid_file: Path,
        writer: JsonlWriter,
        session_id: str,
        latency: LatencyRecorder,
        interval_seconds: float,
        started_monotonic: float,
    ) -> None:
        self.pid_file = pid_file
        self.writer = writer
        self.session_id = session_id
        self.latency = latency
        self.interval_seconds = interval_seconds
        self.started_monotonic = started_monotonic
        self.samples: list[dict[str, object]] = []
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    @staticmethod
    def parse_ps(output: str) -> tuple[MetricRow, ...]:
        rows: list[MetricRow] = []
        for line in output.splitlines():
            fields = line.split()
            if len(fields) < 4:
                continue
            try:
                rows.append(MetricRow(int(fields[0]), int(fields[1]), int(fields[2]), float(fields[3])))
            except ValueError:
                continue
        return tuple(rows)

    @staticmethod
    def tree_metrics(root_pid: int, rows: Iterable[MetricRow]) -> TreeMetrics | None:
        rows = tuple(rows)
        by_parent: dict[int, list[MetricRow]] = {}
        by_pid: dict[int, MetricRow] = {}
        for row in rows:
            by_parent.setdefault(row.ppid, []).append(row)
            by_pid[row.pid] = row
        if root_pid not in by_pid:
            return None
        rss_kb = 0
        cpu_percent = 0.0
        pending = [root_pid]
        seen: set[int] = set()
        while pending:
            pid = pending.pop()
            if pid in seen:
                continue
            seen.add(pid)
            row = by_pid.get(pid)
            if row is not None:
                rss_kb += row.rss_kb
                cpu_percent += row.cpu_percent
            pending.extend(child.pid for child in by_parent.get(pid, ()) if child.pid != pid)
        return TreeMetrics(rss_kb, round(cpu_percent, 2))

    def sample_once(self) -> dict[str, object] | None:
        try:
            pid = int(self.pid_file.read_text(encoding="ascii").strip())
            result = subprocess.run(
                ["ps", "-axo", "pid=,ppid=,rss=,%cpu="],
                check=False,
                capture_output=True,
                text=True,
            )
            metrics = self.tree_metrics(pid, self.parse_ps(result.stdout))
        except (OSError, ValueError, UnicodeError):
            return None
        if metrics is None:
            return None
        latencies = self.latency.snapshot()
        elapsed = max(0.0, time.monotonic() - self.started_monotonic)
        sample: dict[str, object] = {
            "schema": SCHEMA,
            "kind": "sample",
            "sessionId": self.session_id,
            "elapsedSeconds": round(elapsed, 3),
            "rssKb": metrics.rss_kb,
            "cpuPercent": metrics.cpu_percent,
            "turnsCompleted": len(latencies),
            "lastTurnLatencyMs": latencies[-1] if latencies else None,
            "p50TurnLatencyMs": percentile(latencies, 0.50),
            "p95TurnLatencyMs": percentile(latencies, 0.95),
        }
        self.samples.append(sample)
        self.writer.append(sample)
        return sample

    def _run(self) -> None:
        # The immediate sample makes short proof runs useful while preserving one-minute cadence.
        self.sample_once()
        while not self._stop.wait(self.interval_seconds):
            self.sample_once()

    def start(self) -> None:
        self._thread = threading.Thread(target=self._run, name=f"marathon-metrics-{self.session_id}", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=max(2.0, self.interval_seconds + 1.0))


def percentile(values: Iterable[int | float], quantile: float) -> int | None:
    numbers = sorted(float(value) for value in values)
    if not numbers:
        return None
    if not 0 <= quantile <= 1:
        raise ValueError("quantile must be between 0 and 1")
    position = (len(numbers) - 1) * quantile
    lower = math.floor(position)
    upper = math.ceil(position)
    value = numbers[lower] + (numbers[upper] - numbers[lower]) * (position - lower)
    return round(value)


def rss_slope_kb_per_hour(samples: Iterable[dict[str, object]], warmup_seconds: float) -> float:
    points = [
        (float(sample["elapsedSeconds"]), float(sample["rssKb"]))
        for sample in samples
        if float(sample["elapsedSeconds"]) >= warmup_seconds and sample.get("rssKb") is not None
    ]
    if len(points) < 2:
        return 0.0
    mean_x = sum(point[0] for point in points) / len(points)
    mean_y = sum(point[1] for point in points) / len(points)
    denominator = sum((x - mean_x) ** 2 for x, _ in points)
    if denominator == 0:
        return 0.0
    slope_kb_per_second = sum((x - mean_x) * (y - mean_y) for x, y in points) / denominator
    return round(slope_kb_per_second * 3600, 2)


def turn_count(hours: float, interval_seconds: float) -> int:
    if hours <= 0 or interval_seconds <= 0:
        raise ValueError("hours and interval_seconds must be positive")
    return max(1, math.floor(hours * 3600 / interval_seconds))


def bracketed_paste(value: str) -> list[InputAction]:
    return [
        InputAction(0.0, "write", BRACKETED_PASTE_START),
        InputAction(0.0, "write", value.encode("utf-8")),
        InputAction(0.0, "write", BRACKETED_PASTE_END),
    ]


def _settle(marker: str, *, backend: str, timeout: float, metric: str | None = None) -> list[InputAction]:
    if backend == "echo":
        return [wait_for(marker, timeout=timeout, metric=metric)]
    # Keep the same busy/idle handshake as drive_persona_soak for real providers. The busy marker
    # prevents an already-visible composer from satisfying the idle wait before the turn starts.
    return [
        wait_for("to interrupt", timeout=min(timeout, 30.0), compact=True),
        wait_for("type a task", timeout=timeout, metric=metric),
    ]


def _model_turn(prompt: str, turn: int, *, backend: str, interval_seconds: float, timeout: float) -> list[InputAction]:
    marker = f"Echo: marathon turn {turn}"
    actions = [InputAction(interval_seconds, "write", prompt.encode("utf-8")), submit()]
    return actions + _settle(marker, backend=backend, timeout=timeout, metric="turnLatency")


def _code_turn(turn: int, *, backend: str, interval_seconds: float, timeout: float) -> list[InputAction]:
    code = f"# marathon-code-{turn}\n{CODE_PASTE}"
    actions = [InputAction(interval_seconds, "write", BRACKETED_PASTE_START)]
    actions.append(InputAction(0.0, "write", code.encode("utf-8")))
    actions.append(InputAction(0.0, "write", BRACKETED_PASTE_END))
    actions.append(submit())
    return actions + _settle("Echo: # marathon-code", backend=backend, timeout=timeout, metric="turnLatency")


def _cost_actions(interval_seconds: float) -> list[InputAction]:
    return [
        InputAction(interval_seconds, "write", b"/cost"),
        submit(),
        wait_for("session:", timeout=30.0),
        wait_for("type a task", timeout=30.0, metric="turnLatency"),
    ]


def _status_actions(interval_seconds: float) -> list[InputAction]:
    return [
        InputAction(interval_seconds, "write", b"/status --json"),
        submit(),
        wait_for("credentialStoreInspected", timeout=30.0, compact=True),
        wait_for("type a task", timeout=30.0, metric="turnLatency"),
    ]


def _model_picker_actions(interval_seconds: float) -> list[InputAction]:
    return [
        InputAction(interval_seconds, "write", b"/model"),
        submit(),
        wait_for("select", timeout=30.0),
        InputAction(0.1, "write", b"\x1b"),
        wait_for("type a task", timeout=30.0, metric="turnLatency"),
    ]


def _long_paste_turn(turn: int, *, backend: str, interval_seconds: float, timeout: float) -> list[InputAction]:
    value = f"long-input-marathon-{turn} " + LONG_INPUT
    actions = [InputAction(interval_seconds, "write", BRACKETED_PASTE_START)]
    actions.append(InputAction(0.0, "write", value.encode("utf-8")))
    actions.append(InputAction(0.0, "write", BRACKETED_PASTE_END))
    actions.append(submit())
    return actions + _settle("done in", backend=backend, timeout=timeout, metric="maintenanceLatency")


def _compact_actions(interval_seconds: float, *, backend: str, timeout: float) -> list[InputAction]:
    actions = [InputAction(interval_seconds, "write", b"/compact"), submit()]
    if backend == "echo":
        # The compact receipt is a transient history row; search committed history rather than only the newest frame.
        actions.append(wait_for("/compact:", timeout=timeout, latest=False))
        actions.append(wait_for("type a task", timeout=30.0, metric="maintenanceLatency"))
    else:
        actions.append(wait_for("type a task", timeout=timeout, metric="maintenanceLatency"))
    return actions


def marathon_actions(
    turns: int,
    interval_seconds: float,
    *,
    backend: str = "echo",
    settle_timeout: float = DEFAULT_SETTLE_TIMEOUT_SECONDS,
) -> list[InputAction]:
    """Build one long-lived PTY schedule; turn 200 deliberately exercises both periodic paths."""
    if turns < 1:
        raise ValueError("turns must be positive")
    actions = start_actions()
    for turn in range(1, turns + 1):
        kind = MIX[(turn - 1) % len(MIX)]
        if kind == "plain":
            actions.extend(
                _model_turn(
                    f"marathon turn {turn}: give a one-line acknowledgement",
                    turn,
                    backend=backend,
                    interval_seconds=interval_seconds,
                    timeout=settle_timeout,
                )
            )
        elif kind == "code":
            actions.extend(_code_turn(turn, backend=backend, interval_seconds=interval_seconds, timeout=settle_timeout))
        elif kind == "cost":
            actions.extend(_cost_actions(interval_seconds))
        elif kind == "status":
            actions.extend(_status_actions(interval_seconds))
        else:
            actions.extend(_model_picker_actions(interval_seconds))
        if turn % 100 == 0:
            actions.extend(_long_paste_turn(turn, backend=backend, interval_seconds=interval_seconds, timeout=settle_timeout))
        if turn % 200 == 0:
            actions.extend(_compact_actions(interval_seconds, backend=backend, timeout=settle_timeout))
    actions.extend([wait_for("type a task", timeout=30.0), InputAction(0.0, "write", b"/exit"), submit()])
    return actions


def _session_id(ordinal: int) -> str:
    return f"marathon-{ordinal:02d}"


def run_session(
    *,
    root: Path,
    node: str,
    output_dir: Path,
    platform: str,
    ordinal: int,
    turns: int,
    interval_seconds: float,
    hours: float,
    sample_interval_seconds: float,
    warmup_seconds: float,
    rss_growth_kb_per_hour: float,
    backend: str,
    model: str | None,
    settle_timeout: float,
) -> dict[str, object]:
    session_id = _session_id(ordinal)
    recording = output_dir / f"{session_id}.raw"
    pid_file = output_dir / f"{session_id}.pid"
    omega_home = output_dir / f"{session_id}.omega-home"
    recording.unlink(missing_ok=True)
    pid_file.unlink(missing_ok=True)
    if omega_home.is_dir():
        shutil.rmtree(omega_home)
    started = time.monotonic()
    latency = LatencyRecorder()
    writer = JsonlWriter(output_dir / "metrics.jsonl")
    sampler = ProcessTreeMetricsSampler(
        pid_file=pid_file,
        writer=writer,
        session_id=session_id,
        latency=latency,
        interval_seconds=sample_interval_seconds,
        started_monotonic=started,
    )
    run = None
    error: str | None = None
    timed_out = False
    timeout = hours * 3600 + max(600.0, turns * 5.0)
    try:
        with tempfile.TemporaryDirectory(prefix=f"omega-marathon-{ordinal:02d}-", dir="/tmp") as workspace:
            environment = isolated_journey_environment(omega_home)
            sampler.start()
            try:
                run = run_under_script(
                    platform=platform,
                    recording=recording,
                    command=tracked_command(tui_command(node, root, workspace, backend, model), pid_file),
                    actions=marathon_actions(
                        turns,
                        interval_seconds,
                        backend=backend,
                        settle_timeout=settle_timeout,
                    ),
                    env=environment,
                    timeout=timeout,
                    rows=24,
                    columns=80,
                    timing=latency,
                    before_exit=sampler.sample_once,
                )
            except PtyMilestoneTimeout as exc:
                error = str(exc)
                timed_out = True
            except (PtyProcessExited, PtyProcessTimeout) as exc:
                error = str(exc)
                timed_out = isinstance(exc, PtyProcessTimeout)
            except (OSError, RuntimeError, ValueError) as exc:
                error = str(exc)
            finally:
                sampler.stop()
    finally:
        pid_file.unlink(missing_ok=True)
    if run is not None and run.exit_code != 0:
        error = error or f"TUI exited with code {run.exit_code}"
    latencies = latency.snapshot()
    slope = rss_slope_kb_per_hour(sampler.samples, warmup_seconds)
    rss_growth_exceeded = len([sample for sample in sampler.samples if float(sample["elapsedSeconds"]) >= warmup_seconds]) >= 2 and slope > rss_growth_kb_per_hour
    if rss_growth_exceeded:
        error = error or (
            f"RSS slope {slope:.2f} KiB/hour exceeds {rss_growth_kb_per_hour:.2f} KiB/hour after warm-up"
        )
    result: dict[str, object] = {
        "sessionId": session_id,
        "ordinal": ordinal,
        "backend": backend,
        "model": model,
        "turnsRequested": turns,
        "turnsCompleted": len(latencies),
        "intervalSeconds": interval_seconds,
        "durationMs": round((time.monotonic() - started) * 1000),
        "peakRssKb": max((int(sample["rssKb"]) for sample in sampler.samples), default=0),
        "rssSamples": len(sampler.samples),
        "rssSlopeKbPerHour": slope,
        "rssGrowthExceeded": rss_growth_exceeded,
        "turnLatenciesMs": latencies,
        "turnLatencyP50Ms": percentile(latencies, 0.50),
        "turnLatencyP95Ms": percentile(latencies, 0.95),
        "timeout": timed_out,
        "exitCode": run.exit_code if run is not None else None,
        "settled": error is None and len(latencies) == turns,
    }
    if error is not None:
        result["error"] = error
    writer.append({"schema": SCHEMA, "kind": "session", **result})
    return result


def session_failed(session: dict[str, object]) -> bool:
    return (
        bool(session.get("timeout"))
        or bool(session.get("error"))
        or bool(session.get("rssGrowthExceeded"))
        or int(session.get("turnsCompleted", 0)) != int(session.get("turnsRequested", 0))
    )


def run_marathon(
    root: Path,
    node: str,
    output_dir: Path,
    *,
    sessions: int,
    hours: float,
    interval_seconds: float,
    sample_interval_seconds: float,
    warmup_seconds: float,
    rss_growth_kb_per_hour: float,
    backend: str,
    model: str | None,
    settle_timeout: float,
) -> tuple[dict[str, object], int]:
    if sessions < 1:
        raise ValueError("sessions must be positive")
    turns = turn_count(hours, interval_seconds)
    platform = host_platform()
    started_at = time.time()
    output_dir.mkdir(parents=True, exist_ok=True)
    with ThreadPoolExecutor(max_workers=sessions, thread_name_prefix="tui-marathon") as pool:
        futures = [
            pool.submit(
                run_session,
                root=root,
                node=node,
                output_dir=output_dir,
                platform=platform,
                ordinal=ordinal,
                turns=turns,
                interval_seconds=interval_seconds,
                hours=hours,
                sample_interval_seconds=sample_interval_seconds,
                warmup_seconds=warmup_seconds,
                rss_growth_kb_per_hour=rss_growth_kb_per_hour,
                backend=backend,
                model=model,
                settle_timeout=settle_timeout,
            )
            for ordinal in range(1, sessions + 1)
        ]
        results = [future.result() for future in futures]
    latencies = [latency for result in results for latency in result["turnLatenciesMs"]]
    report: dict[str, object] = {
        "schema": SCHEMA,
        "status": "fail" if any(session_failed(result) for result in results) else "pass",
        "backend": backend,
        "model": model,
        "startedAt": started_at,
        "finishedAt": time.time(),
        "metrics": str(output_dir / "metrics.jsonl"),
        "configuration": {
            "sessions": sessions,
            "hours": hours,
            "turnIntervalSeconds": interval_seconds,
            "turnsPerSession": turns,
            "sampleIntervalSeconds": sample_interval_seconds,
            "warmupSeconds": warmup_seconds,
            "rssGrowthKbPerHour": rss_growth_kb_per_hour,
            "platform": platform,
        },
        "rssSlopeKbPerHour": {
            result["sessionId"]: result["rssSlopeKbPerHour"] for result in results
        },
        "turnLatencyP50Ms": percentile(latencies, 0.50),
        "turnLatencyP95Ms": percentile(latencies, 0.95),
        "sessions": results,
    }
    report_path = output_dir / "marathon.json"
    report_path.write_text(json.dumps(report, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(
        f"MARATHON status={report['status']} sessions={sessions} turns={turns} "
        f"p50_ms={report['turnLatencyP50Ms']} p95_ms={report['turnLatencyP95Ms']} "
        f"report={report_path}",
        flush=True,
    )
    return report, 1 if report["status"] == "fail" else 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=Path(os.environ.get("TUI_E2E_MARATHON_OUT_DIR", "/tmp/omega-tui-marathon")))
    parser.add_argument("--sessions", type=int, default=DEFAULT_SESSIONS)
    parser.add_argument("--hours", type=float, default=DEFAULT_HOURS)
    parser.add_argument("--interval-seconds", type=float, default=DEFAULT_INTERVAL_SECONDS)
    parser.add_argument("--sample-interval-seconds", type=float, default=DEFAULT_SAMPLE_INTERVAL_SECONDS)
    parser.add_argument("--warmup-seconds", type=float, default=DEFAULT_WARMUP_SECONDS)
    parser.add_argument("--rss-growth-kb-per-hour", type=float, default=DEFAULT_RSS_GROWTH_KB_PER_HOUR)
    parser.add_argument("--settle-timeout", type=float, default=DEFAULT_SETTLE_TIMEOUT_SECONDS)
    parser.add_argument("--backend", default="echo")
    parser.add_argument("--model")
    parser.add_argument("--skip-build", action="store_true")
    args = parser.parse_args(argv)
    if (
        args.sessions < 1
        or args.hours <= 0
        or args.interval_seconds <= 0
        or args.sample_interval_seconds <= 0
        or args.warmup_seconds < 0
        or args.rss_growth_kb_per_hour < 0
        or args.settle_timeout <= 0
    ):
        parser.error("sessions must be positive; durations and thresholds must be non-negative")
    root = resolve_repo_root()
    node = resolve_node_executable()
    args.out.mkdir(parents=True, exist_ok=True)
    ensure_built(root, args.skip_build, node)
    _, status = run_marathon(
        root,
        node,
        args.out,
        sessions=args.sessions,
        hours=args.hours,
        interval_seconds=args.interval_seconds,
        sample_interval_seconds=args.sample_interval_seconds,
        warmup_seconds=args.warmup_seconds,
        rss_growth_kb_per_hour=args.rss_growth_kb_per_hour,
        backend=args.backend,
        model=args.model,
        settle_timeout=args.settle_timeout,
    )
    return status


if __name__ == "__main__":
    raise SystemExit(main())
