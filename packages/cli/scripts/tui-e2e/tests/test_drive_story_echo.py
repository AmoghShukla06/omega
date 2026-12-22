from __future__ import annotations

import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))

from drive_story_echo import (  # noqa: E402
    STORY_PROMPT,
    STORY_TRUST_RESPONSE,
    STORY_UNKNOWN_MODEL,
    classify_story_transcript,
    story_actions,
    story_command,
)


class DriveStoryEchoTests(unittest.TestCase):
    def test_trust_uses_esc_not_bare_letter(self) -> None:
        payloads = [action.data for action in story_actions() if action.kind == "write"]
        self.assertIn(b"\x1b", payloads)
        self.assertNotIn(b"r", payloads)
        self.assertNotIn(b"t", payloads)
        self.assertNotIn(b"R", payloads)
        self.assertNotIn(b"T", payloads)

    def test_trust_request_and_card_echo_does_not_count_as_response(self) -> None:
        raw = (
            "New directory — trust check\n"
            "run reduced\n"
            f"{STORY_PROMPT}\n"
        )
        results = {item.id: item.status for item in classify_story_transcript(raw)}
        self.assertEqual(results["story.trust-esc"], "fail")

    def test_command_is_local_echo_lean_no_onboarding(self) -> None:
        argv = story_command("/opt/node/bin/node", Path("/repo"), "/tmp/ws")
        self.assertEqual(argv[0], "/opt/node/bin/node")
        self.assertIn("--backend", argv)
        self.assertEqual(argv[argv.index("--backend") + 1], "echo")
        self.assertIn("--lean", argv)
        self.assertIn("--local", argv)
        self.assertIn("--no-onboarding", argv)
        self.assertIn("--tui", argv)
        self.assertNotIn("--demo", argv)
        joined = " ".join(argv)
        self.assertNotIn("openai", joined)
        self.assertNotIn("gpt-", joined)

    def test_classify_scores_a_synthetic_successful_transcript(self) -> None:
        raw = (
            "New directory — trust check\n"
            "run reduced\n"
            f"{STORY_TRUST_RESPONSE}\n"
            f"{STORY_PROMPT}\n"
            f"Echo: {STORY_PROMPT}\n"
            "interrupted\n"
            f'"{STORY_UNKNOWN_MODEL}" isn\'t a known model — opening the picker\n'
        )
        results = {item.id: item.status for item in classify_story_transcript(raw)}
        self.assertEqual(results["story.start"], "pass")
        self.assertEqual(results["story.trust-esc"], "pass")
        self.assertEqual(results["story.typed"], "pass")
        self.assertEqual(results["story.submit"], "pass")
        self.assertEqual(results["story.cancel-esc"], "pass")
        self.assertEqual(results["story.error"], "pass")

    def test_trust_response_matches_when_the_terminal_wraps_it(self) -> None:
        wrapped = STORY_TRUST_RESPONSE.replace(" asks again", "                \n asks again")
        raw = f"New directory — trust check\n{wrapped}\n"
        results = {item.id: item.status for item in classify_story_transcript(raw)}
        self.assertEqual(results["story.trust-esc"], "pass")

    def test_classify_is_honest_when_cancel_never_appears(self) -> None:
        raw = (
            "type a task, or /help\n"
            f"{STORY_PROMPT}\n"
            f"Echo: {STORY_PROMPT}\n"
            f'"{STORY_UNKNOWN_MODEL}" isn\'t a known model\n'
        )
        results = {item.id: item.status for item in classify_story_transcript(raw)}
        self.assertEqual(results["story.cancel-esc"], "unsupported")
        self.assertEqual(results["story.error"], "fail")
        self.assertNotEqual(results["story.cancel-esc"], "pass")

    def test_request_echo_does_not_count_as_model_error(self) -> None:
        raw = (
            "type a task, or /help\n"
            f"/model {STORY_UNKNOWN_MODEL}\n"
        )
        results = {item.id: item.status for item in classify_story_transcript(raw)}
        self.assertEqual(results["story.error"], "fail")
