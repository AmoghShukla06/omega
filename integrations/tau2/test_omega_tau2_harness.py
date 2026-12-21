"""Offline unit tests for integrations/tau2 Omega policy-verified harness primitives."""

from __future__ import annotations

import datetime
import pytest

from integrations.tau2 import calc_tools, fact_engine, llm_router, verdict_utils


class TestCalcTools:
    def test_date_difference_and_weekdays(self) -> None:
        report = calc_tools.date_difference_report("2026-01-05", "2026-01-12")
        assert "7" in report
        assert calc_tools.weekdays_between(datetime.date(2026, 1, 5), datetime.date(2026, 1, 12)) == 5

    def test_add_days_calendar_and_business(self) -> None:
        cal = calc_tools.add_days_report("2026-01-09", 3, business_days=False)
        assert "2026-01-12" in cal
        biz = calc_tools.add_days_report("2026-01-09", 1, business_days=True)
        assert "2026-01-12" in biz

    def test_calculate_report_arithmetic_and_sandbox(self) -> None:
        ok = calc_tools.calculate_report("125.50 * 2 + 19")
        assert "270" in ok
        bad = calc_tools.calculate_report("__import__('os').system('echo nope')")
        assert "error" in bad.lower() or "unsupported" in bad.lower()


class TestFactEngine:
    def test_parse_date_any_and_extract_current_date(self) -> None:
        assert fact_engine.parse_date_any("2024-05-15") == datetime.date(2024, 5, 15)
        extracted = fact_engine.extract_current_date("The current time is 2024-05-15 15:00:00 EST.")
        assert extracted == datetime.date(2024, 5, 15)

    def test_id_grounding_detects_unobserved_ids(self) -> None:
        corpus = 'User: cancel reservation #AB1234. Tool: {"reservation_id": "#AB1234", "status": "confirmed"}'
        assert (
            fact_engine.check_id_grounding(
                tool_name="cancel_reservation",
                arguments={"reservation_id": "#AB1234"},
                observed_text_corpus=corpus,
            )
            is None
        )
        err = fact_engine.check_id_grounding(
            tool_name="cancel_reservation",
            arguments={"reservation_id": "#ZZ9999"},
            observed_text_corpus=corpus,
        )
        assert err is not None and "#ZZ9999" in err


class TestVerdictUtils:
    def test_safe_parse_args_and_unwrap_json_reply(self) -> None:
        assert verdict_utils.safe_parse_args('{"a": 1}') == {"a": 1}
        assert verdict_utils.safe_parse_args({"a": 2}) == {"a": 2}
        assert verdict_utils.safe_parse_args("not json") == {}
        assert verdict_utils.unwrap_json_reply('{"response": "Hello"}') == "Hello"
        assert verdict_utils.unwrap_json_reply("Plain text") == "Plain text"

    def test_parse_prewrite_and_prereply_verdicts(self) -> None:
        ok, _ = verdict_utils.parse_prewrite_verdict("VERDICT: ALLOW")
        assert ok is True
        blocked, reason = verdict_utils.parse_prewrite_verdict(
            "VERDICT: BLOCK: Missing explicit user confirmation"
        )
        assert blocked is False
        assert "confirmation" in reason.lower()

        pass_reply, _ = verdict_utils.parse_prereply_verdict("VERDICT: ACCEPT")
        assert pass_reply is True
        refute_reply, refute_reason = verdict_utils.parse_prereply_verdict(
            "VERDICT: REFUTE: Unverified fee figure"
        )
        assert refute_reply is False
        assert "fee" in refute_reason.lower()

    def test_evidence_grounded(self) -> None:
        corpus = verdict_utils.norm_for_grounding(
            "Policy section 4.2: Basic economy tickets cannot be modified after 24 hours."
        )
        grounded, quotes = verdict_utils.evidence_grounded(
            'EVIDENCE: "Basic economy tickets cannot be modified after 24 hours."\nVERDICT: BLOCK: Basic economy',
            corpus,
        )
        assert grounded is True
        assert len(quotes) == 1
        ungrounded, _ = verdict_utils.evidence_grounded(
            'EVIDENCE: "All passengers receive complimentary upgrades on international routes."',
            corpus,
        )
        assert ungrounded is False


class TestLlmRouter:
    def test_spend_tracker_budget_guard(self) -> None:
        tracker = llm_router.configure_router(
            pause_usd=1.0, hard_usd=2.0, or_concurrency=2, agent_concurrency=2, initial_or_usd=0.0
        )
        tracker.check_budget()
        tracker.add_openrouter("openai/gpt-4.1", "nlJudge", 0.5)
        tracker.check_budget()
        tracker.add_openrouter("openai/gpt-4.1", "nlJudge", 0.6)
        with pytest.raises(llm_router.BudgetExceededError):
            tracker.check_budget()
        snap = tracker.snapshot()
        assert snap["or_calls"] == 2
        assert snap["actual_openrouter_usd"] == pytest.approx(1.1)

    def test_estimate_cost_respects_cache_discount(self) -> None:
        full_gpt41 = llm_router._estimate_cost("openai/gpt-4.1", 1_000_000, 0, 0)
        cached_gpt41 = llm_router._estimate_cost("openai/gpt-4.1", 1_000_000, 0, 1_000_000)
        assert full_gpt41 == pytest.approx(2.0)
        assert cached_gpt41 == pytest.approx(0.5)

        full_opus = llm_router._estimate_cost("anthropic/claude-opus-5.5", 1_000_000, 0, 0)
        cached_opus = llm_router._estimate_cost("anthropic/claude-opus-5.5", 1_000_000, 0, 1_000_000)
        assert full_opus == pytest.approx(4.0)
        assert cached_opus == pytest.approx(0.2)


class TestKbCompiler:
    def test_compiler_instantiates_on_empty_docs(self) -> None:
        pytest.importorskip("numpy")
        from integrations.tau2.kb_compiler import StructuralPolicyCompiler

        compiler = StructuralPolicyCompiler([])
        assert compiler is not None
