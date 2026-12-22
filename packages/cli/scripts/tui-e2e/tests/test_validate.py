from __future__ import annotations

import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))

from validate import MILESTONE_COUNT, clean_stream, receipt, redact, validate_stream  # noqa: E402
from drive import (  # noqa: E402
    TERMINAL_PARSE_TAIL_BYTES,
    committed_terminal_latest_contains,
    journey_transcript_results,
    terminal_frames,
)


class ValidatorTests(unittest.TestCase):
    def test_ansi_cleaning_and_ordered_milestones(self) -> None:
        raw = "\x1b[31mOMEGA\x1b[0m managed fixture task fixture-memory fixture Society progress managed streamed response managed cancel confirmed"
        self.assertIn("OMEGA", clean_stream(raw))
        results = validate_stream(raw)
        self.assertTrue(all(result.status == "pass" for result in results))

    def test_out_of_order_transcript_fails_without_echoing_secret_data(self) -> None:
        results = validate_stream("OMEGA managed streamed response managed fixture task fixture-memory fixture Society progress managed cancel confirmed")
        self.assertEqual(results[4].status, "fail")

    def test_journey_does_not_join_primary_and_resume_recordings(self) -> None:
        primary_raw = "OMEGA managed fixture task fixture-memory"
        resume_raw = "fixture Society progress managed streamed response managed cancel confirmed"

        joined_results = validate_stream(primary_raw + resume_raw)
        self.assertTrue(all(result.status == "pass" for result in joined_results))

        primary_results = journey_transcript_results(primary_raw)
        self.assertEqual(
            [result.status for result in primary_results],
            ["pass", "pass", "pass", "fail", "fail", "fail"],
        )
        resume_results = journey_transcript_results(resume_raw)
        self.assertEqual(
            [result.status for result in resume_results],
            ["fail", "fail", "fail", "pass", "pass", "pass"],
        )

    def test_receipt_has_fixed_count_and_redacts_credential_shapes(self) -> None:
        raw = "authorization: bearer sk-never-print-this-value"
        report = receipt(validate_stream(raw), raw)
        self.assertEqual(report["milestoneCount"], MILESTONE_COUNT)
        self.assertNotIn("sk-never-print-this-value", redact(raw))
        self.assertEqual(redact("api_key=topsecret"), "api_key=[REDACTED]")
        self.assertEqual(redact("fixture bearer", ("fixture bearer",)), "[REDACTED]")

    def test_terminal_frames_ignores_private_keyboard_csi_prefixes(self) -> None:
        frames = terminal_frames("\x1b[>4;1mOMEGA\x1b[0m", 4, 20)
        self.assertTrue(frames)
        self.assertIn("OMEGA", "\n".join(frames[-1]))

    def test_latest_frame_wait_does_not_match_stale_history(self) -> None:
        captured = bytearray(b"\x1b[?2026l\x1b[2J\x1b[HOLD\x1b[?2026h\x1b[?2026l\x1b[2J\x1b[HNEW\x1b[?2026h\x1b[?2026l")
        self.assertTrue(committed_terminal_latest_contains(captured, b"NEW", 4, 20))
        self.assertFalse(committed_terminal_latest_contains(captured, b"OLD", 4, 20))

    def test_latest_frame_wait_bounds_capture_parsing(self) -> None:
        captured = bytearray(b"x" * (TERMINAL_PARSE_TAIL_BYTES + 1))
        captured.extend(b"\x1b[2J\x1b[HNEW\x1b[?2026l")
        self.assertTrue(committed_terminal_latest_contains(captured, b"NEW", 4, 20))
