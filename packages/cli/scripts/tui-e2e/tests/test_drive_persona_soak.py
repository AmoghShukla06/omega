from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))

from drive import (  # noqa: E402
    InputAction,
    PtyMilestoneTimeout,
    PtyProcessExited,
    PtyProcessTimeout,
    PtyRun,
    marker_in,
)
from drive_persona_soak import (  # noqa: E402
    BRACKETED_PASTE_END,
    BRACKETED_PASTE_START,
    DEFAULT_CONCURRENCY,
    DEFAULT_WAVES,
    CODE_PASTE,
    LONG_INPUT,
    PERSONAS,
    ProcessRow,
    ProcessTreeSampler,
    SUBMIT_DELAY,
    classify_transcript,
    long_input_actions,
    session_failed,
    slash_heavy_actions,
    tracked_command,
    tui_command,
    wave_summary,
    persona_actions,
)


class DrivePersonaSoakTests(unittest.TestCase):
    def test_defaults_cover_eight_personas_and_two_sessions_per_wave(self) -> None:
        self.assertEqual(DEFAULT_WAVES, 3)
        self.assertEqual(DEFAULT_CONCURRENCY, 2)
        self.assertEqual(
            [persona.name for persona in PERSONAS],
            ["coder", "non-coder", "slash-heavy", "unicode", "narrow", "interrupter", "burst-typist", "long-input"],
        )
        self.assertEqual(len(PERSONAS) * DEFAULT_CONCURRENCY, 16)

    def test_every_persona_submit_has_a_delay_for_ink(self) -> None:
        returns = [
            action
            for persona in PERSONAS
            for action in persona.actions()
            if action.kind == "write" and action.data == b"\r"
        ]
        self.assertGreaterEqual(len(returns), len(PERSONAS))
        self.assertTrue(all(action.delay >= SUBMIT_DELAY for action in returns))

    def test_command_passes_backend_and_model_without_credentials(self) -> None:
        command = tui_command("node", Path("/repo"), "/tmp/ws", "openai", "model-x")
        self.assertEqual(command[-6:], ["--backend", "openai", "--model", "model-x", "--workspace", "/tmp/ws"])
        self.assertNotIn("API_KEY", " ".join(command))

    def test_non_echo_persona_actions_time_the_turn_until_the_composer_is_idle(self) -> None:
        persona = next(item for item in PERSONAS if item.name == "coder")
        waits = [action for action in persona_actions(persona, "openai") if action.kind == "wait_for"]
        markers = [action.data.decode() for action in waits]
        self.assertNotIn("done in", markers)
        self.assertFalse(any(marker.startswith("Echo:") for marker in markers))
        timed = [index for index, action in enumerate(waits) if action.metric == "turnTime"]
        self.assertEqual([waits[index].data for index in timed], [b"type a task"])
        self.assertTrue(all(waits[index].latest for index in timed))
        busy = waits[timed[0] - 1]
        self.assertEqual((busy.data, busy.compact), (b"to interrupt", True))
        self.assertIn("do not run it", CODE_PASTE)

    def test_non_echo_narrow_answer_passes_without_done_in(self) -> None:
        persona = next(item for item in PERSONAS if item.name == "narrow")
        raw = "▌ omega  welcome\n▌ you  narrow question\n▌ omega  What's your narrow question?\n   worked 21s\n › type a task"
        results = {item["id"]: item["status"] for item in classify_transcript(persona, raw, 0, backend="cliproxy")}
        self.assertEqual(results["narrow.response"], "pass")
        unanswered = "▌ omega  welcome\n▌ you  narrow question\n › type a task"
        results = {item["id"]: item["status"] for item in classify_transcript(persona, unanswered, 0, backend="cliproxy")}
        self.assertEqual(results["narrow.response"], "fail")

    def test_status_marker_survives_a_hard_wrap(self) -> None:
        status_wait = next(action for action in slash_heavy_actions() if action.data == b"credentialStoreInspected")
        self.assertTrue(status_wait.compact)
        self.assertTrue(marker_in('"credentialStoreInsp\n  ected":false', "credentialStoreInspected", compact=True))
        self.assertFalse(marker_in('"credentialStoreInsp\n  ected":false', "credentialStoreInspected"))
        persona = next(item for item in PERSONAS if item.name == "slash-heavy")
        raw = 'select\nsession: 0 turns\n"modelTurn":false,"credentialStoreInsp  ected":false}'
        results = {item["id"]: item["status"] for item in classify_transcript(persona, raw, 0, backend="cliproxy")}
        self.assertEqual(results["slash-heavy.status"], "pass")

    def test_non_echo_wide_turn_needs_done_in_after_its_user_row(self) -> None:
        coder = next(item for item in PERSONAS if item.name == "coder")
        stalled = "▌ you  def greet(name):\n▌ omega  ▓░░ thinking…\n⚠ Omega wants to run this command\n"
        results = {item["id"]: item["status"] for item in classify_transcript(coder, stalled, 0, backend="cliproxy")}
        self.assertEqual(results["coder.response"], "fail")
        failed = "▌ you  def greet(name):\n▌ omega  thinking\n✗ failed after 4s — rate limited\n"
        results = {item["id"]: item["status"] for item in classify_transcript(coder, failed, 0, backend="cliproxy")}
        self.assertEqual(results["coder.response"], "fail")

    def test_non_echo_follow_up_must_settle_after_its_own_user_row(self) -> None:
        persona = next(item for item in PERSONAS if item.name == "interrupter")
        dropped = "▌ you  interrupt me\n▌ omega  Sure.\n✓ done in 2s\n› follow-up after Esc\n› type a task\n"
        results = {item["id"]: item["status"] for item in classify_transcript(persona, dropped, 0, backend="cliproxy")}
        self.assertEqual(results["interrupter.follow-up"], "fail")
        answered = dropped + "▌ you  follow-up after Esc\n▌ omega  Done.\n✓ done in 3s\n"
        results = {item["id"]: item["status"] for item in classify_transcript(persona, answered, 0, backend="cliproxy")}
        self.assertEqual(results["interrupter.follow-up"], "pass")

    def test_non_echo_answer_counts_a_turn_settled_before_later_commands(self) -> None:
        persona = next(item for item in PERSONAS if item.name == "non-coder")
        raw = "type a task, or /help\n▌ you  Why is the sky blue?\n▌ omega  Rayleigh scattering.\n✓ done in 18s\n/help\ncommands\nsession saved\n"
        results = {item["id"]: item["status"] for item in classify_transcript(persona, raw, 0, backend="cliproxy")}
        self.assertEqual(results["non-coder.answer"], "pass")
        failed = raw.replace("Rayleigh scattering.", "Message failed: the AI provider rejected the current credential.")
        results = {item["id"]: item["status"] for item in classify_transcript(persona, failed, 0, backend="cliproxy")}
        self.assertEqual(results["non-coder.answer"], "fail")

    def test_command_is_echo_only_and_pid_wrapper_execs_direct_cli(self) -> None:
        command = tui_command("/opt/node/bin/node", Path("/repo"), "/tmp/ws")
        self.assertEqual(command[0], "/opt/node/bin/node")
        for flag in ("--local", "--lean", "--no-onboarding", "--backend", "echo", "--tui"):
            self.assertIn(flag, command)
        self.assertNotIn("openai", " ".join(command))
        wrapped = tracked_command(command, Path("/tmp/tui.pid"))
        self.assertEqual(wrapped[:3], ["/bin/sh", "-c", 'printf "%s\\n" "$$" > "$1"; shift; exec "$@"'])
        self.assertEqual(wrapped[4], "/tmp/tui.pid")
        self.assertEqual(wrapped[5:], command)

    def test_long_input_is_at_least_twenty_kib_and_bracketed(self) -> None:
        actions = long_input_actions()
        payloads = [action.data for action in actions if action.kind == "write"]
        self.assertIn(BRACKETED_PASTE_START, payloads)
        self.assertIn(BRACKETED_PASTE_END, payloads)
        self.assertIn(LONG_INPUT.encode("utf-8"), payloads)
        self.assertGreaterEqual(len(LONG_INPUT.encode("utf-8")), 20 * 1024)
        self.assertEqual([action.latest for action in actions if action.kind == "wait_for"], [True, True, True, True])

    def test_classifier_uses_clean_stream_and_keeps_cancel_unsupported(self) -> None:
        persona = next(item for item in PERSONAS if item.name == "interrupter")
        raw = "\x1b[2JEcho: follow-up after Esc\r\n"
        results = {item["id"]: item["status"] for item in classify_transcript(persona, raw, 0)}
        self.assertEqual(results["interrupter.first-response"], "unsupported")
        self.assertEqual(results["interrupter.cancel"], "unsupported")
        self.assertEqual(results["interrupter.follow-up"], "pass")
        self.assertEqual(results["session.exit"], "pass")

    def test_classifier_marks_missing_response_as_failure(self) -> None:
        persona = next(item for item in PERSONAS if item.name == "coder")
        results = classify_transcript(persona, "type a task, or /help", 0)
        self.assertEqual(results[0]["status"], "fail")
        self.assertEqual(results[-1]["status"], "pass")

    def test_process_tree_rss_sums_root_and_descendants(self) -> None:
        rows = (
            ProcessRow(100, 1, 40),
            ProcessRow(101, 100, 60),
            ProcessRow(102, 101, 30),
            ProcessRow(999, 1, 500),
        )
        self.assertEqual(ProcessTreeSampler.tree_rss_kb(100, rows), 130)

    def test_process_sampler_mocks_ps_and_tracks_peak(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            pid_file = Path(temp) / "tui.pid"
            pid_file.write_text("100\n", encoding="ascii")
            sampler = ProcessTreeSampler(pid_file)
            with patch(
                "drive_persona_soak.subprocess.run",
                return_value=SimpleNamespace(stdout="100 1 40\n101 100 60\n"),
            ) as ps:
                sampler.sample_once()
            ps.assert_called_once_with(
                ["ps", "-axo", "pid=,ppid=,rss="],
                check=False,
                capture_output=True,
                text=True,
            )
            self.assertEqual(sampler.peak_rss_kb, 100)
            self.assertEqual(sampler.samples, 1)

    def test_wave_summary_and_failure_semantics_include_timeouts(self) -> None:
        passing = {"timeout": False, "peakRssKb": 12, "milestones": [{"status": "pass"}]}
        unsupported = {"timeout": False, "peakRssKb": 20, "milestones": [{"status": "unsupported"}]}
        timed_out = {"timeout": True, "peakRssKb": 30, "milestones": [{"status": "unsupported"}]}
        self.assertFalse(session_failed(passing))
        self.assertFalse(session_failed(unsupported))
        self.assertTrue(session_failed(timed_out))
        summary = wave_summary(2, [passing, unsupported, timed_out], 1234, [1.0, 2.0, 3.0])
        self.assertEqual(summary["sessions"], 3)
        self.assertEqual(summary["passedSessions"], 2)
        self.assertEqual(summary["failedSessions"], 1)
        self.assertEqual(summary["timeouts"], 1)
        self.assertEqual(summary["peakRssKb"], 30)

    def test_run_session_uses_mocked_pty_runner_without_running_a_tui(self) -> None:
        persona = next(item for item in PERSONAS if item.name == "coder")
        with tempfile.TemporaryDirectory() as temp:
            output = Path(temp)
            with patch(
                "drive_persona_soak.run_under_script",
                return_value=PtyRun(0, str(output / "missing.raw"), "Echo: def greet", False, True),
            ) as runner, patch("drive_persona_soak.ProcessTreeSampler.start"), patch(
                "drive_persona_soak.ProcessTreeSampler.stop"
            ):
                from drive_persona_soak import run_session

                result = run_session(
                    root=Path("/repo"),
                    node="/opt/node/bin/node",
                    output_dir=output,
                    platform="darwin",
                    wave=1,
                    ordinal=1,
                    persona=persona,
                    timeout=1.0,
                )
            runner.assert_called_once()
            self.assertEqual(result["exitCode"], 0)
            self.assertEqual(result["milestones"][0]["status"], "pass")
            self.assertFalse(result["timeout"])

    def test_run_session_distinguishes_deadline_from_early_exit(self) -> None:
        persona = next(item for item in PERSONAS if item.name == "coder")
        with tempfile.TemporaryDirectory() as temp:
            output = Path(temp)
            for error, expected_timeout, expected_exit in (
                (PtyMilestoneTimeout("milestone deadline expired"), True, None),
                (PtyProcessExited("child exited", 17), False, 17),
                (PtyProcessTimeout("child hung", -9), True, -9),
            ):
                with patch("drive_persona_soak.run_under_script", side_effect=error), patch(
                    "drive_persona_soak.ProcessTreeSampler.start"
                ), patch("drive_persona_soak.ProcessTreeSampler.stop"):
                    from drive_persona_soak import run_session

                    result = run_session(
                        root=Path("/repo"),
                        node="/opt/node/bin/node",
                        output_dir=output,
                        platform="darwin",
                        wave=1,
                        ordinal=1,
                        persona=persona,
                        timeout=1.0,
                    )
                self.assertEqual(result["timeout"], expected_timeout)
                self.assertEqual(result["exitCode"], expected_exit)

    def test_pty_process_errors_preserve_child_exit_status(self) -> None:
        self.assertEqual(PtyProcessExited("exited", 23).exit_code, 23)
        self.assertEqual(PtyProcessTimeout("timed out", -9).exit_code, -9)


if __name__ == "__main__":
    unittest.main()
