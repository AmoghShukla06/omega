from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))

from drive import InputAction  # noqa: E402
from drive_marathon_soak import (  # noqa: E402
    DEFAULT_HOURS,
    DEFAULT_INTERVAL_SECONDS,
    DEFAULT_RSS_GROWTH_KB_PER_HOUR,
    DEFAULT_SESSIONS,
    DEFAULT_WARMUP_SECONDS,
    MIX,
    MetricRow,
    ProcessTreeMetricsSampler,
    JsonlWriter,
    LatencyRecorder,
    marathon_actions,
    percentile,
    rss_slope_kb_per_hour,
    session_failed,
    turn_count,
)


class DriveMarathonSoakTests(unittest.TestCase):
    def test_defaults_are_three_windows_for_eighteen_hours(self) -> None:
        self.assertEqual(DEFAULT_SESSIONS, 3)
        self.assertEqual(DEFAULT_HOURS, 18.0)
        self.assertEqual(DEFAULT_INTERVAL_SECONDS, 60.0)
        self.assertEqual(DEFAULT_WARMUP_SECONDS, 300.0)
        self.assertEqual(DEFAULT_RSS_GROWTH_KB_PER_HOUR, 256 * 1024)
        self.assertEqual(turn_count(DEFAULT_HOURS, DEFAULT_INTERVAL_SECONDS), 1080)

    def test_percentile_interpolates_and_empty_is_none(self) -> None:
        self.assertIsNone(percentile([], 0.95))
        self.assertEqual(percentile([10, 20, 30, 40], 0.50), 25)
        self.assertEqual(percentile([10, 20, 30, 40], 0.95), 38)

    def test_ps_parser_and_tree_metrics_include_descendants(self) -> None:
        rows = ProcessTreeMetricsSampler.parse_ps("100 1 40 1.5\n101 100 60 2.25\n102 101 30 0.25\n999 1 500 90\n")
        tree = ProcessTreeMetricsSampler.tree_metrics(100, rows)
        self.assertEqual((tree.rss_kb, tree.cpu_percent), (130, 4.0))
        self.assertEqual(rows[1], MetricRow(101, 100, 60, 2.25))

    def test_tree_metrics_returns_none_for_dead_root(self) -> None:
        rows = ProcessTreeMetricsSampler.parse_ps("101 100 60 2.25\n")
        self.assertIsNone(ProcessTreeMetricsSampler.tree_metrics(100, rows))

    def test_rss_slope_ignores_warmup_and_reports_kib_per_hour(self) -> None:
        samples = [
            {"elapsedSeconds": 0, "rssKb": 100},
            {"elapsedSeconds": 300, "rssKb": 200},
            {"elapsedSeconds": 3900, "rssKb": 300},
        ]
        self.assertEqual(rss_slope_kb_per_hour(samples, 300), 100.0)
        self.assertEqual(rss_slope_kb_per_hour(samples[:1], 0), 0.0)

    def test_schedule_rotates_commands_and_adds_long_paste_and_compact(self) -> None:
        actions = marathon_actions(200, 0.1)
        writes = [action.data for action in actions if action.kind == "write"]
        self.assertIn(b"/cost", writes)
        self.assertIn(b"/status --json", writes)
        self.assertIn(b"/model", writes)
        self.assertIn(b"/compact", writes)
        self.assertIn(b"\x1b[200~", writes)
        self.assertTrue(any(b"long-input-marathon-100" in value for value in writes))
        self.assertTrue(any(b"long-input-marathon-200" in value for value in writes))
        self.assertEqual(sum(action.data == b"\r" for action in actions), 204)
        self.assertEqual(sum(action.metric == "turnLatency" for action in actions), 200)
        self.assertEqual(sum(action.metric == "maintenanceLatency" for action in actions), 3)
        compact_waits = [action for action in actions if action.data == b"/compact:"]
        self.assertEqual(len(compact_waits), 1)
        self.assertFalse(compact_waits[0].latest)
        self.assertTrue(all(action.delay >= 0 for action in actions))

    def test_schedule_has_a_minute_delay_before_each_turn(self) -> None:
        actions = marathon_actions(5, 60.0)
        delayed = [action for action in actions if action.kind == "write" and action.delay == 60.0]
        self.assertEqual(len(delayed), 5)

    def test_real_backend_uses_idle_settle_handshake(self) -> None:
        actions = marathon_actions(1, 0.1, backend="cliproxy")
        waits = [action.data.decode() for action in actions if action.kind == "wait_for"]
        self.assertIn("to interrupt", waits)
        self.assertIn("type a task", waits)
        self.assertNotIn("Echo: marathon turn 1", waits)

    def test_jsonl_writer_writes_one_complete_line(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "metrics.jsonl"
            JsonlWriter(path).append({"kind": "sample", "rssKb": 7})
            self.assertEqual(path.read_text(encoding="utf-8"), '{"kind":"sample","rssKb":7}\n')

    def test_latency_recorder_retains_all_turns(self) -> None:
        recorder = LatencyRecorder()
        recorder["turnLatency"] = 20
        recorder["turnLatency"] = 40
        self.assertEqual(recorder.snapshot(), [20, 40])

    def test_sampler_skips_dead_root_snapshot(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            pid_file = root / "tui.pid"
            pid_file.write_text("999\n", encoding="ascii")
            metrics = root / "metrics.jsonl"
            sampler = ProcessTreeMetricsSampler(
                pid_file=pid_file,
                writer=JsonlWriter(metrics),
                session_id="marathon-01",
                latency=LatencyRecorder(),
                interval_seconds=60,
                started_monotonic=0,
            )
            with patch(
                "drive_marathon_soak.subprocess.run",
                return_value=type("Result", (), {"stdout": "100 1 40 1.5\n"})(),
            ):
                self.assertIsNone(sampler.sample_once())
            self.assertFalse(metrics.exists())

    def test_sampler_records_latency_and_rss_snapshot(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            pid_file = root / "tui.pid"
            pid_file.write_text("100\n", encoding="ascii")
            metrics = root / "metrics.jsonl"
            latency = LatencyRecorder()
            latency["turnLatency"] = 50
            sampler = ProcessTreeMetricsSampler(
                pid_file=pid_file,
                writer=JsonlWriter(metrics),
                session_id="marathon-01",
                latency=latency,
                interval_seconds=60,
                started_monotonic=0,
            )
            with patch("drive_marathon_soak.time.monotonic", return_value=5), patch(
                "drive_marathon_soak.subprocess.run",
                return_value=type("Result", (), {"stdout": "100 1 40 1.5\n101 100 60 2.25\n"})(),
            ):
                sample = sampler.sample_once()
            self.assertEqual(sample["rssKb"], 100)
            self.assertEqual(sample["cpuPercent"], 3.75)
            self.assertEqual(sample["p95TurnLatencyMs"], 50)
            self.assertEqual(metrics.read_text(encoding="utf-8").count("\n"), 1)

    def test_session_failure_is_strict_for_timeout_error_or_growth(self) -> None:
        passing = {
            "timeout": False,
            "error": None,
            "rssGrowthExceeded": False,
            "turnsRequested": 3,
            "turnsCompleted": 3,
        }
        self.assertFalse(session_failed(passing))
        self.assertTrue(session_failed({**passing, "timeout": True}))
        self.assertTrue(session_failed({**passing, "error": "turn did not settle"}))
        self.assertTrue(session_failed({**passing, "rssGrowthExceeded": True}))
        self.assertTrue(session_failed({**passing, "turnsCompleted": 2}))


if __name__ == "__main__":
    unittest.main()
