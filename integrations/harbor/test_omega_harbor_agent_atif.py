"""OmegaHarborAgent's ATIF-v1.8 output and the AgentContext it fills, checked with Harbor's own validator."""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

import pytest

pytest.importorskip("harbor.utils.trajectory_validator")

from harbor.models.agent.context import AgentContext  # noqa: E402
from harbor.utils.trajectory_validator import TrajectoryValidator  # noqa: E402

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from integrations.harbor.omega_harbor_agent import OmegaHarborAgent  # noqa: E402

AT = "2026-12-22T00:00:00.000Z"


def _populate(logs_dir: Path) -> tuple[AgentContext, dict[str, Any]]:
    agent = OmegaHarborAgent(logs_dir=logs_dir, model_name="openai/gpt-4o-mini", version="1.9.0")
    context = AgentContext()
    agent.populate_context_post_run(context)
    path = logs_dir / "trajectory.json"
    validator = TrajectoryValidator()
    assert validator.validate(path, validate_images=False), validator.get_errors()
    return context, json.loads(path.read_text(encoding="utf-8"))


def _events(logs_dir: Path, *events: dict[str, Any]) -> None:
    lines = [json.dumps({"at": AT, **event}) for event in ({"type": "run.started", "run_id": "run-1"}, *events)]
    (logs_dir / "omega-events.jsonl").write_text("\n".join(lines) + "\n", encoding="utf-8")


def test_v1_6_label_of_a_released_cli_becomes_v1_8(tmp_path: Path) -> None:
    metrics = {"prompt_tokens": 100, "completion_tokens": 50, "cached_tokens": 40, "cost_usd": 0.01}
    call = {"tool_call_id": "call-1", "function_name": "file_read", "arguments": {"path": "a.txt"}}
    result = {"source_call_id": "call-1", "content": "A", "extra": {"ok": True}}  # `extra` is a v1.7 field
    (tmp_path / "trajectory.json").write_text(json.dumps({
        "schema_version": "ATIF-v1.6",
        "session_id": "session-1",
        "agent": {"name": "omega", "version": "1.9.0", "model_name": "gpt-4o-mini"},
        "steps": [
            {"step_id": 1, "source": "user", "message": "Read a.txt."},
            {"step_id": 2, "source": "agent", "message": "", "tool_calls": [call],
             "observation": {"results": [result]}, "metrics": metrics},
        ],
        "final_metrics": {**{f"total_{key}": value for key, value in metrics.items()}, "total_steps": 2},
    }), encoding="utf-8")

    context, trajectory = _populate(tmp_path)

    assert trajectory["schema_version"] == "ATIF-v1.8"
    assert trajectory["steps"][1]["observation"]["results"] == [result]
    assert context.metadata is not None and context.metadata["atif_schema_version"] == "ATIF-v1.8"
    assert (context.n_input_tokens, context.n_output_tokens, context.n_cache_tokens) == (100, 50, 40)
    assert context.cost_usd == 0.01
    assert context.model_usage is not None and context.model_usage["gpt-4o-mini"].cost_usd == 0.01


def test_events_fallback_counts_reasoning_as_completion(tmp_path: Path) -> None:
    _events(
        tmp_path,
        {"type": "model.delta", "text": "Done."},
        {"type": "model.completed"},
        {"type": "turn.completed", "cost_usd": 0.02,
         "usage": {"inputTokens": 100, "outputTokens": 20, "reasoningTokens": 30, "cacheReadInputTokens": 40}},
    )

    context, trajectory = _populate(tmp_path)

    assert trajectory["schema_version"] == "ATIF-v1.8"
    assert (context.n_input_tokens, context.n_output_tokens, context.n_cache_tokens) == (100, 50, 40)
    assert context.cost_usd == 0.02


@pytest.mark.parametrize("ending", [[], [{"type": "turn.completed"}]], ids=["killed", "no usage"])
def test_run_without_reported_usage_is_unknown_not_zero(tmp_path: Path, ending: list[dict[str, Any]]) -> None:
    _events(tmp_path, {"type": "model.delta", "text": "Working."}, {"type": "model.completed"}, *ending)

    context, trajectory = _populate(tmp_path)

    assert trajectory["final_metrics"] == {"total_steps": 2}
    assert (context.n_input_tokens, context.n_output_tokens, context.n_cache_tokens) == (None, None, None)
    assert context.cost_usd is None
    assert context.model_usage is None


def test_result_without_a_recorded_call_stays_valid(tmp_path: Path) -> None:
    _events(
        tmp_path,
        {"type": "model.delta", "text": "Reading."},
        {"type": "model.completed"},
        {"type": "tool.finished", "call_id": "lost", "output": "A", "ok": True},
    )

    _, trajectory = _populate(tmp_path)

    assert trajectory["steps"][1]["observation"]["results"] == [{"content": "A", "extra": {"ok": True}}]
