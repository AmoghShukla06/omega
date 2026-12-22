# Copyright 2026 Future AGI. Licensed under the Apache License, Version 2.0.
"""Offline unit tests for Omega Tool-Contract Runtime primitives."""

from __future__ import annotations

import json
import unittest
from unittest import mock

import integrations.bfcl.omega_tool_harness as harness
from integrations.bfcl.omega_tool_harness import (
    OMEGA_MEMORY_QUERY_CONTRACT,
    OMEGA_MEMORY_WRITE_CONTRACT,
    OMEGA_MULTI_TURN_CONTRACT,
    OMEGA_SINGLE_TURN_CONTRACT,
    OMEGA_WEB_RESEARCH_CONTRACT,
    OmegaAntiThrashGuard,
    OmegaExecutionLedger,
    OmegaGoalStack,
    OmegaHarnessSession,
    OmegaToolContractValidator,
    clip_tool_output,
    detect_tool_execution_error,
    detect_tool_surface,
    merge_system_prompt,
    omega_failure_signature,
    omega_jaccard,
)


SAMPLE_TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "get_weather",
            "description": "Get weather for a city",
            "parameters": {
                "type": "object",
                "properties": {
                    "city": {"type": "string", "description": "City name"},
                    "unit": {
                        "type": "string",
                        "description": "Temperature unit [Enum]: [\"celsius\", \"fahrenheit\"]",
                    },
                    "days": {"type": "integer", "description": "Forecast horizon"},
                },
                "required": ["city"],
            },
        },
    }
]


class TestToolContractValidator(unittest.TestCase):
    def test_valid_call_passes(self) -> None:
        v = OmegaToolContractValidator(SAMPLE_TOOLS)
        ok, parsed, err, reason = v.validate_call(
            "get_weather", json.dumps({"city": "Boston", "unit": "celsius"})
        )
        self.assertTrue(ok)
        self.assertEqual(parsed, {"city": "Boston", "unit": "celsius"})
        self.assertEqual(err, "")
        self.assertEqual(reason, "")

    def test_unknown_tool_blocked(self) -> None:
        v = OmegaToolContractValidator(SAMPLE_TOOLS)
        ok, parsed, err, reason = v.validate_call("nonexistent_tool", "{}")
        self.assertFalse(ok)
        self.assertIsNone(parsed)
        self.assertEqual(reason, "unknown_tool")
        self.assertIn("get_weather", err)

    def test_missing_required_blocked(self) -> None:
        v = OmegaToolContractValidator(SAMPLE_TOOLS)
        ok, _, err, reason = v.validate_call("get_weather", "{}")
        self.assertFalse(ok)
        self.assertEqual(reason, "missing_required")
        self.assertIn("city", err)

    def test_inline_enum_violation_blocked(self) -> None:
        v = OmegaToolContractValidator(SAMPLE_TOOLS)
        ok, _, err, reason = v.validate_call(
            "get_weather", json.dumps({"city": "Boston", "unit": "kelvin"})
        )
        self.assertFalse(ok)
        self.assertEqual(reason, "enum_violation")
        self.assertIn("celsius", err)

    def test_null_optional_type_mismatch(self) -> None:
        v = OmegaToolContractValidator(SAMPLE_TOOLS)
        ok, _, err, reason = v.validate_call(
            "get_weather", json.dumps({"city": "Boston", "days": None})
        )
        self.assertFalse(ok)
        self.assertEqual(reason, "type_mismatch")
        self.assertIn("omit optional parameters", err)

    def test_additional_properties_blocked(self) -> None:
        v = OmegaToolContractValidator(SAMPLE_TOOLS)
        ok, _, err, reason = v.validate_call(
            "get_weather", json.dumps({"city": "Boston", "extra": 1})
        )
        self.assertFalse(ok)
        self.assertEqual(reason, "unknown_param")
        self.assertIn("extra", err)

    def test_invalid_json_blocked(self) -> None:
        v = OmegaToolContractValidator(SAMPLE_TOOLS)
        ok, _, _, reason = v.validate_call("get_weather", "{bad json")
        self.assertFalse(ok)
        self.assertEqual(reason, "invalid_json")

    def test_stdlib_fallback_matches_jsonschema(self) -> None:
        with mock.patch.object(harness, "_Draft202012Validator", None):
            v = OmegaToolContractValidator(SAMPLE_TOOLS)
            ok, _, _, reason = v.validate_call("get_weather", "{}")
            self.assertFalse(ok)
            self.assertEqual(reason, "missing_required")
            ok2, _, _, reason2 = v.validate_call(
                "get_weather", json.dumps({"city": "NYC", "unit": "bad"})
            )
            self.assertFalse(ok2)
            self.assertEqual(reason2, "enum_violation")
            ok3, parsed, _, _ = v.validate_call(
                "get_weather", json.dumps({"city": "NYC", "days": 3})
            )
            self.assertTrue(ok3)
            self.assertEqual(parsed, {"city": "NYC", "days": 3})


class TestRuntimePrimitives(unittest.TestCase):
    def test_surface_detection(self) -> None:
        self.assertEqual(detect_tool_surface(SAMPLE_TOOLS, []), "general")
        web_tools = [
            {"type": "function", "function": {"name": "search_engine_query"}},
            {"type": "function", "function": {"name": "fetch_url_content"}},
        ]
        self.assertEqual(detect_tool_surface(web_tools, []), "web_search")
        mem_tools = [
            {"type": "function", "function": {"name": "core_memory_add"}},
            {"type": "function", "function": {"name": "archival_memory_key_search"}},
        ]
        self.assertEqual(
            detect_tool_surface(mem_tools, [{"role": "system", "content": "Store facts."}]),
            "memory_write",
        )
        self.assertEqual(
            detect_tool_surface(
                mem_tools,
                [{"role": "system", "content": "Respond with {\x27answer\x27: ..., \x27context\x27: ...}"}],
            ),
            "memory_query",
        )

    def test_merge_system_prompt(self) -> None:
        msgs = [{"role": "user", "content": "Hi"}]
        out = merge_system_prompt(msgs, "SYS")
        self.assertEqual(out[0], {"role": "system", "content": "SYS"})
        self.assertEqual(len(out), 2)

        msgs2 = [{"role": "system", "content": "EXISTING"}, {"role": "user", "content": "Hi"}]
        out2 = merge_system_prompt(msgs2, "EXTRA")
        self.assertEqual(len(out2), 2)
        self.assertIn("EXISTING", out2[0]["content"])
        self.assertIn("EXTRA", out2[0]["content"])

    def test_anti_thrash_guard(self) -> None:
        guard = OmegaAntiThrashGuard(similarity_threshold=0.8, repeats_before_escalate=2)
        self.assertIsNone(guard.check_duplicate_failed("foo", {"a": 1}))
        r1 = guard.record_failure("foo", {"a": 1}, "Error: permission denied for folder")
        self.assertFalse(r1["thrashing"])
        self.assertIsNotNone(guard.check_duplicate_failed("foo", {"a": 1}))
        r2 = guard.record_failure("foo", {"a": 2}, "Error: permission denied for folder")
        self.assertTrue(r2["thrashing"])
        guard.record_success()
        self.assertIsNone(guard.check_duplicate_failed("foo", {"a": 1}))

    def test_goal_stack_and_ledger(self) -> None:
        gs = OmegaGoalStack(max_open_frames=2, render_top_k=2)
        gs.push("Goal one", 0)
        gs.push("Goal two", 1)
        gs.push("Goal three", 2)
        self.assertEqual(gs.depth(), 2)
        rendered = gs.render(2)
        self.assertIn("Goal three", rendered)
        self.assertEqual(gs.pop_all_done(3), 2)
        self.assertEqual(gs.depth(), 0)

        ledger = OmegaExecutionLedger(max_entries=2)
        ledger.record(0, "a", {"x": 1}, "ok1", False)
        ledger.record(0, "b", {"x": 2}, "err", True)
        ledger.record(1, "c", {"x": 3}, "ok3", False)
        out = ledger.render()
        self.assertNotIn("ok1", out)
        self.assertIn("[ERR] b", out)
        self.assertIn("[OK] c", out)

    def test_error_detection_and_clipping(self) -> None:
        self.assertIsNotNone(detect_tool_execution_error("Error during execution: boom"))
        self.assertEqual(detect_tool_execution_error("{\"error\": \"not found\"}"), "not found")
        self.assertIsNone(detect_tool_execution_error("{\"status\": \"ok\"}"))
        clipped = clip_tool_output("a" * 50, max_chars=20)
        self.assertIn("truncated 30 chars", clipped)
        self.assertGreater(omega_jaccard(omega_failure_signature("permission denied error"), omega_failure_signature("permission denied error")), 0.9)


class TestOmegaHarnessSession(unittest.TestCase):
    def test_single_turn_contract_and_intercept(self) -> None:
        sess = OmegaHarnessSession(is_interactive=False)
        msgs = sess.prepare_first_turn(SAMPLE_TOOLS, [{"role": "user", "content": "Weather?"}])
        self.assertEqual(msgs[0]["role"], "system")
        self.assertIn(OMEGA_SINGLE_TURN_CONTRACT[:40], msgs[0]["content"])

        ok, fb, _ = sess.validate_tool_calls(
            [{"id": "c1", "function": {"name": "get_weather", "arguments": "{}"}}]
        )
        self.assertFalse(ok)
        self.assertEqual(sess.schema_intercepts, 1)
        self.assertEqual(fb[0]["tool_call_id"], "c1")

    def test_multi_turn_goal_carryover_and_recovery(self) -> None:
        sess = OmegaHarnessSession(is_interactive=True, max_step_limit=3)
        msgs0 = sess.prepare_first_turn(SAMPLE_TOOLS, [{"role": "user", "content": "Check Boston"}])
        self.assertIn(OMEGA_MULTI_TURN_CONTRACT[:40], msgs0[0]["content"])

        # Turn 0 abstains (0 executed calls) -> pushed to goal stack on turn 1
        msgs1 = sess.prepare_next_turn([{"role": "user", "content": "Here is the tool"}])
        self.assertIn("[GOAL STACK", msgs1[0]["content"])
        self.assertEqual(sess.goal_carryovers, 1)

        # Tool returns error -> recovery diagnostic + anti-thrash duplicate block
        ok, _, parsed = sess.validate_tool_calls(
            [{"id": "c1", "function": {"name": "get_weather", "arguments": "{\"city\": \"Boston\"}"}}]
        )
        self.assertTrue(ok)
        tool_msgs, budget = sess.process_execution_results(
            ["{\"error\": \"auth required\"}"], ["c1"], parsed
        )
        self.assertIsNone(budget)
        self.assertIn("[OMEGA ERROR RECOVERY]", tool_msgs[0]["content"])
        self.assertEqual(sess.error_recoveries, 1)

        ok_dup, fb_dup, _ = sess.validate_tool_calls(
            [{"id": "c2", "function": {"name": "get_weather", "arguments": "{\"city\": \"Boston\"}"}}]
        )
        self.assertFalse(ok_dup)
        self.assertEqual(sess.anti_thrash_blocks, 1)
        self.assertIn("[OMEGA ANTI-THRASH GUARD]", fb_dup[0]["content"])

    def test_web_search_step_budget_guard(self) -> None:
        web_tools = [
            {"type": "function", "function": {"name": "search_engine_query", "parameters": {"type": "object", "properties": {"keywords": {"type": "string"}}, "required": ["keywords"]}}},
            {"type": "function", "function": {"name": "fetch_url_content", "parameters": {"type": "object", "properties": {"url": {"type": "string"}}, "required": ["url"]}}},
        ]
        sess = OmegaHarnessSession(is_interactive=True, max_step_limit=2)
        msgs0 = sess.prepare_first_turn(web_tools, [{"role": "user", "content": "Who won?"}])
        self.assertIn(OMEGA_WEB_RESEARCH_CONTRACT[:40], msgs0[0]["content"])
        _, budget1 = sess.process_execution_results(["[]"], ["c1"], [("search_engine_query", {"keywords": "q"})])
        self.assertIsNotNone(budget1)
        self.assertIn("[OMEGA STEP BUDGET]", budget1["content"])
        self.assertFalse(sess.should_force_qa_synthesis())
        sess.process_execution_results(["[]"], ["c2"], [("search_engine_query", {"keywords": "q2"})])
        self.assertTrue(sess.should_force_qa_synthesis())

    def test_memory_surfaces_select_contracts(self) -> None:
        mem_tools = [
            {"type": "function", "function": {"name": "core_memory_add"}},
            {"type": "function", "function": {"name": "archival_memory_key_search"}},
        ]
        s_write = OmegaHarnessSession(is_interactive=True)
        m_w = s_write.prepare_first_turn(mem_tools, [{"role": "system", "content": "Record facts."}])
        self.assertIn(OMEGA_MEMORY_WRITE_CONTRACT[:40], m_w[0]["content"])
        s_query = OmegaHarnessSession(is_interactive=True)
        m_q = s_query.prepare_first_turn(mem_tools, [{"role": "system", "content": "Return {\"answer\": \"...\"}"}])
        self.assertIn(OMEGA_MEMORY_QUERY_CONTRACT[:40], m_q[0]["content"])


if __name__ == "__main__":
    unittest.main()
