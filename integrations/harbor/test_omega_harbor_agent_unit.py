"""Unit tests for OmegaHarborAgent SOTA upgrades (skills, MCP, self-verify, fusion, api_mode, backends)."""

from __future__ import annotations

import asyncio
import importlib
import json
import sys
import types
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT))


def _load_omega_harbor_module() -> Any:
    """Import omega_harbor_agent using real harbor when installed, or lightweight stubs otherwise."""
    try:
        import harbor.agents.installed.base  # noqa: F401
        return importlib.import_module("integrations.harbor.omega_harbor_agent")
    except ModuleNotFoundError:
        pass

    # Lightweight stub hierarchy matching Harbor's BaseInstalledAgent interface for offline unit tests.
    harbor_pkg = types.ModuleType("harbor")
    agents_pkg = types.ModuleType("harbor.agents")
    auth_mod = types.ModuleType("harbor.agents.agent_auth_resolution")
    caps_mod = types.ModuleType("harbor.agents.capabilities")
    opts_mod = types.ModuleType("harbor.agents.options")
    installed_pkg = types.ModuleType("harbor.agents.installed")
    installed_base_mod = types.ModuleType("harbor.agents.installed.base")
    envs_pkg = types.ModuleType("harbor.environments")
    envs_base_mod = types.ModuleType("harbor.environments.base")
    models_pkg = types.ModuleType("harbor.models")
    api_fmt_mod = types.ModuleType("harbor.models.model_api_format")
    agent_ctx_pkg = types.ModuleType("harbor.models.agent")
    agent_ctx_mod = types.ModuleType("harbor.models.agent.context")
    traj_mod = types.ModuleType("harbor.models.trajectories")
    utils_pkg = types.ModuleType("harbor.utils")
    traj_utils_mod = types.ModuleType("harbor.utils.trajectory_utils")

    class ProviderAccess:
        def __init__(self, **kwargs: Any) -> None:
            self.__dict__.update(kwargs)

    class ModelConnectionSpec:
        def __init__(self, **kwargs: Any) -> None:
            self.__dict__.update(kwargs)

    class AgentCapabilities:
        def __init__(self, **kwargs: Any) -> None:
            self.__dict__.update(kwargs)

    class InstalledAgentOptions:
        pass

    class ModelApiFormat:
        OPENAI_CHAT_COMPLETIONS = "openai_chat_completions"
        ANTHROPIC_MESSAGES = "anthropic_messages"

    class BaseEnvironment:
        default_user = None

    class AgentContext:
        def __init__(self) -> None:
            self.n_input_tokens = None
            self.n_output_tokens = None
            self.n_cache_tokens = None
            self.cost_usd = None
            self.model_usage = None
            self.metadata = None

    class BaseInstalledAgent:
        def __init__(
            self,
            logs_dir: Path,
            model_name: str | None = None,
            version: str | None = None,
            skills_dir: str | None = None,
            mcp_servers: list[Any] | None = None,
            *args: Any,
            **kwargs: Any,
        ) -> None:
            self.logs_dir = logs_dir
            self.model_name = model_name
            self._version = version
            self.skills_dir = skills_dir
            self.mcp_servers = mcp_servers
            self.environment_logs_dir = Path("/logs/agent")

        async def exec_as_agent(self, environment: Any, command: str, env: dict[str, str] | None = None) -> Any:
            return await environment.exec(command=command, env=env)

        async def exec_as_root(self, environment: Any, command: str, env: dict[str, str] | None = None) -> Any:
            return await environment.exec(command=command, env=env, user="root")

    def with_prompt_template(fn: Any) -> Any:
        return fn

    auth_mod.ModelConnectionSpec = ModelConnectionSpec
    auth_mod.ProviderAccess = ProviderAccess
    caps_mod.AgentCapabilities = AgentCapabilities
    opts_mod.InstalledAgentOptions = InstalledAgentOptions
    installed_base_mod.BaseInstalledAgent = BaseInstalledAgent
    installed_base_mod.with_prompt_template = with_prompt_template
    envs_base_mod.BaseEnvironment = BaseEnvironment
    api_fmt_mod.ModelApiFormat = ModelApiFormat
    agent_ctx_mod.AgentContext = AgentContext
    class _StubModel:
        def __init__(self, **kwargs: Any) -> None:
            self.__dict__.update(kwargs)

        def model_copy(self, *, update: dict[str, Any] | None = None) -> "_StubModel":
            merged = dict(self.__dict__)
            if update:
                merged.update(update)
            return type(self)(**merged)

        def to_json_dict(self) -> dict[str, Any]:
            def _conv(v: Any) -> Any:
                if isinstance(v, _StubModel):
                    return v.to_json_dict()
                if isinstance(v, list):
                    return [_conv(x) for x in v]
                if isinstance(v, dict):
                    return {k: _conv(val) for k, val in v.items()}
                return v

            return {k: _conv(v) for k, v in self.__dict__.items()}

    for cls_name in ("Agent", "FinalMetrics", "Metrics", "Observation", "ObservationResult", "Step", "ToolCall", "Trajectory"):
        setattr(traj_mod, cls_name, type(cls_name, (_StubModel,), {}))
    traj_utils_mod.compute_model_usage = lambda _t: None
    traj_utils_mod.format_trajectory_json = lambda d: json.dumps(d)

    inserted: list[str] = []
    for name, mod in {
        "harbor": harbor_pkg,
        "harbor.agents": agents_pkg,
        "harbor.agents.agent_auth_resolution": auth_mod,
        "harbor.agents.capabilities": caps_mod,
        "harbor.agents.options": opts_mod,
        "harbor.agents.installed": installed_pkg,
        "harbor.agents.installed.base": installed_base_mod,
        "harbor.environments": envs_pkg,
        "harbor.environments.base": envs_base_mod,
        "harbor.models": models_pkg,
        "harbor.models.model_api_format": api_fmt_mod,
        "harbor.models.agent": agent_ctx_pkg,
        "harbor.models.agent.context": agent_ctx_mod,
        "harbor.models.trajectories": traj_mod,
        "harbor.utils": utils_pkg,
        "harbor.utils.trajectory_utils": traj_utils_mod,
    }.items():
        if name not in sys.modules:
            sys.modules[name] = mod
            inserted.append(name)

    try:
        sys.modules.pop("integrations.harbor.omega_harbor_agent", None)
        return importlib.import_module("integrations.harbor.omega_harbor_agent")
    finally:
        for name in inserted:
            sys.modules.pop(name, None)


MOD = _load_omega_harbor_module()
OmegaHarborAgent = MOD.OmegaHarborAgent


class _RecordingEnv:
    default_user = None

    def __init__(self) -> None:
        self.commands: list[tuple[str, dict[str, str] | None]] = []

    async def exec(self, command: str, env: dict[str, str] | None = None, user: Any = None, **kwargs: Any) -> Any:
        self.commands.append((command, env))
        return SimpleNamespace(return_code=0, stdout="", stderr="")


def test_capabilities_node_options_and_stream_timeouts(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # Host env overrides must NOT bleed into sandbox containers
    monkeypatch.setenv("NODE_OPTIONS", "--require /host/nonexistent.js")
    monkeypatch.setenv("OMEGA_MODEL_STREAM_IDLE_TIMEOUT_MS", "999999")
    monkeypatch.setenv("OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS", "999999")
    monkeypatch.setenv("OMEGA_MODEL_API_KEY", "test-key")
    monkeypatch.setenv("MY_FUSION_KEY", "fusion-secret-key")

    agent = OmegaHarborAgent(
        logs_dir=tmp_path,
        model_name="openai/gpt-6.3-astra",
        base_url="http://127.0.0.1:8317/v1",
        reasoning_effort="xhigh",
        api_mode="responses",
        self_verify=True,
        self_verify_max_rounds=2,
        fusion_model="claude-fable-5-2",
        fusion_mode="skeptic",
        fusion_effort="high",
        fusion_max_turns=20,
        fusion_api_key_env="MY_FUSION_KEY",
    )

    assert getattr(agent.capabilities, "atif", False) is True
    assert getattr(agent.capabilities, "skills", False) is True
    assert getattr(agent.capabilities, "mcp_servers", False) is True

    env = agent._build_run_env()
    assert env["OMEGA_TELEMETRY"] == "0"
    assert env["DO_NOT_TRACK"] == "1"
    assert env["NODE_OPTIONS"] == "--max-old-space-size=768"
    assert env["OMEGA_MODEL_STREAM_IDLE_TIMEOUT_MS"] == "150000"
    assert env["OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS"] == "150000"
    assert env["OMEGA_STREAM_IDLE_TIMEOUT_MS"] == "150000"
    assert env["OMEGA_FIRST_BYTE_TIMEOUT_MS"] == "150000"
    assert env["OMEGA_OPENAI_API_MODE"] == "responses"
    assert env["OMEGA_SELF_VERIFY"] == "1"
    assert env["OMEGA_SELF_VERIFY_MAX_ROUNDS"] == "2"
    assert env["OMEGA_FUSION_MODEL"] == "claude-fable-5-2"
    assert env["OMEGA_FUSION_MODE"] == "skeptic"
    assert env["OMEGA_FUSION_EFFORT"] == "high"
    assert env["OMEGA_FUSION_MAX_TURNS"] == "20"
    assert env["OMEGA_FUSION_API_KEY"] == "fusion-secret-key"

    cmd = agent.build_run_command("Solve task")
    assert "--backend gateway" in cmd
    assert "--no-learned-skills" not in cmd
    assert "--effort xhigh" in cmd
    assert "--api-mode responses" in cmd
    assert "--self-verify" in cmd
    assert "--fusion-model claude-fable-5-2" in cmd
    assert "--fusion-mode skeptic" in cmd
    assert "--fusion-effort high" in cmd
    assert "--fusion-max-turns 20" in cmd


def test_fusion_requires_explicit_base_url_and_never_leaks_primary_key(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "primary-openai-key")
    monkeypatch.delenv("OMEGA_MODEL_API_KEY", raising=False)
    monkeypatch.delenv("OMEGA_FUSION_API_KEY", raising=False)

    # Non-gateway primary backend with fusion_model and no fusion_base_url must raise ValueError
    with pytest.raises(ValueError, match="fusion_base_url"):
        OmegaHarborAgent(
            logs_dir=tmp_path,
            model_name="openai/gpt-6.3-astra",
            fusion_model="claude-fable-5-2",
        )

    # With explicit fusion_base_url and no fusion_api_key_env, primary key must NOT be copied to OMEGA_MODEL_API_KEY
    agent = OmegaHarborAgent(
        logs_dir=tmp_path,
        model_name="openai/gpt-6.3-astra",
        fusion_model="claude-fable-5-2",
        fusion_base_url="http://127.0.0.1:9999/v1",
    )
    env = agent._build_run_env()
    assert env["OPENAI_API_KEY"] == "primary-openai-key"
    assert env["OMEGA_FUSION_BASE_URL"] == "http://127.0.0.1:9999/v1"
    assert "OMEGA_MODEL_API_KEY" not in env
    assert "OMEGA_FUSION_API_KEY" not in env


def test_custom_node_heap_and_stream_timeouts_from_options(tmp_path: Path) -> None:
    agent = OmegaHarborAgent(
        logs_dir=tmp_path,
        model_name="openai/gpt-6.3-astra",
        node_max_old_space_mb=512,
        stream_idle_timeout_ms=120_000,
        first_byte_timeout_ms=90_000,
    )
    env = agent._build_run_env()
    assert env["NODE_OPTIONS"] == "--max-old-space-size=512"
    assert env["OMEGA_MODEL_STREAM_IDLE_TIMEOUT_MS"] == "120000"
    assert env["OMEGA_STREAM_IDLE_TIMEOUT_MS"] == "120000"
    assert env["OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS"] == "90000"
    assert env["OMEGA_FIRST_BYTE_TIMEOUT_MS"] == "90000"


def test_anthropic_backend_and_reasoning_effort(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ANTHROPIC_API_KEY", "anth-test-key")
    agent = OmegaHarborAgent(
        logs_dir=tmp_path,
        model_name="anthropic/claude-fable-5-2",
        backend="anthropic",
        base_url="http://127.0.0.1:8317",
        reasoning_effort="max",
    )
    env = agent._build_run_env()
    assert env["ANTHROPIC_API_KEY"] == "anth-test-key"
    assert env["ANTHROPIC_BASE_URL"] == "http://127.0.0.1:8317"
    assert env["OMEGA_REASONING_EFFORT"] == "max"
    cmd = agent.build_run_command("Fix bug")
    assert "--backend anthropic" in cmd
    assert "--model claude-fable-5-2" in cmd
    assert "--effort max" in cmd


def test_skills_discovery_and_mcp_servers_wiring(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OMEGA_MODEL_API_KEY", "test-key")
    mcp_servers = [
        SimpleNamespace(name="local-fs", transport="stdio", command="npx", args=["-y", "mcp-fs"], env={"ROOT": "/app"}),
        SimpleNamespace(name="remote-sse", transport="sse", url="http://127.0.0.1:9000/sse", headers={"X-Token": "tok"}),
    ]
    agent = OmegaHarborAgent(
        logs_dir=tmp_path,
        model_name="deepseek/deepseek-v4.1-flash-1214",
        base_url="http://127.0.0.1:8317/v1",
        reasoning_effort="high",
        skills_dir="/custom/task/skills",
        mcp_servers=mcp_servers,
    )
    env = _RecordingEnv()
    ctx = MOD.AgentContext() if hasattr(MOD, "AgentContext") else SimpleNamespace()
    asyncio.run(agent.run("Run tests", env, ctx))

    # 1) skills sync command, 2) MCP config command, 3) omega chat command
    assert len(env.commands) == 3
    skills_cmd, mcp_cmd, chat_cmd = env.commands[0][0], env.commands[1][0], env.commands[2][0]
    assert "/custom/task/skills" in skills_cmd
    assert "/app/.claude/skills" in skills_cmd
    assert "/root/.claude/skills" in skills_cmd
    assert "/workspace/.claude/skills" in skills_cmd
    assert "cp -rL" in skills_cmd
    assert ".omega/skills" in skills_cmd

    assert "/tmp/hlb-omega-home/config.json" in mcp_cmd
    assert "local-fs" in mcp_cmd
    assert "remote-sse" in mcp_cmd
    assert '"transport": "sse"' in mcp_cmd
    assert "X-Token" in mcp_cmd

    assert "omega chat" in chat_cmd
    assert "--no-learned-skills" not in chat_cmd
    assert "--self-verify" not in chat_cmd


def test_adapter_source_has_no_internal_ids_or_secrets() -> None:
    src = (REPO_ROOT / "integrations" / "harbor" / "omega_harbor_agent.py").read_text(encoding="utf-8")
    assert "OME-" not in src
    assert "sk-" not in src
    assert "timeout_multiplier" not in src


def test_build_run_command_uses_prompt_file_without_instruction_in_cmdline(tmp_path: Path) -> None:
    import base64
    import re

    instruction = "Fix run.sh, solve.py, and archive-tool without triggering pkill -f on /proc/cmdline.\nSecond line."
    agent = OmegaHarborAgent(
        logs_dir=tmp_path,
        model_name="openai/gpt-6.3-astra",
        base_url="http://127.0.0.1:8317/v1",
        reasoning_effort="high",
    )
    cmd = agent.build_run_command(instruction)

    # Instruction text (script names) must NOT appear in omega's argv/cmdline or shell command
    assert "--prompt-file /tmp/hlb-omega-home/prompt.txt" in cmd
    assert "chmod 600 /tmp/hlb-omega-home/prompt.txt" in cmd
    for needle in ("run.sh", "solve.py", "archive-tool", "pkill"):
        assert needle not in cmd

    # Base64 payload written to prompt.txt must round-trip to the exact instruction
    match = re.search(r"printf '%s' ([A-Za-z0-9+/=]+) \| base64 -d > /tmp/hlb-omega-home/prompt\.txt", cmd)
    assert match is not None
    assert base64.b64decode(match.group(1)).decode("utf-8") == instruction


def test_populate_context_post_run_falls_back_on_invalid_trajectory(tmp_path: Path) -> None:
    agent = OmegaHarborAgent(
        logs_dir=tmp_path,
        model_name="openai/gpt-6.3-astra",
        reasoning_effort="high",
    )
    agent._last_instruction = "Fix parser"
    # Write a corrupted trajectory.json that fails validation
    (tmp_path / "trajectory.json").write_text("{not valid json", encoding="utf-8")
    # Write a minimal valid omega-events.jsonl fallback
    events = [
        {"type": "run.started", "run_id": "run-fb-1", "at": "2026-12-21T10:00:00Z"},
        {"type": "model.delta", "text": "Fixed the parser.", "at": "2026-12-21T10:00:01Z"},
        {"type": "model.completed", "at": "2026-12-21T10:00:02Z"},
        {
            "type": "turn.completed",
            "usage": {"inputTokens": 500, "outputTokens": 40, "cacheReadInputTokens": 100},
            "cost_usd": 0.005,
            "at": "2026-12-21T10:00:02Z",
        },
    ]
    (tmp_path / "omega-events.jsonl").write_text(
        "\n".join(json.dumps(e) for e in events) + "\n",
        encoding="utf-8",
    )
    ctx = MOD.AgentContext() if hasattr(MOD, "AgentContext") else SimpleNamespace()
    # Must NOT raise even though trajectory.json was invalid
    agent.populate_context_post_run(ctx)
    if hasattr(MOD.Trajectory, "model_validate"):
        assert ctx.n_input_tokens == 500
        assert ctx.n_output_tokens == 40
        assert ctx.n_cache_tokens == 100
        assert ctx.cost_usd == pytest.approx(0.005)


def test_retry_incomplete_turns_is_strictly_opt_in(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "sk-test")
    default_agent = OmegaHarborAgent(
        logs_dir=tmp_path,
        model_name="openai/gpt-6.3-astra",
    )
    assert "OMEGA_RETRY_INCOMPLETE_TURNS" not in default_agent._build_run_env()

    opt_in_agent = OmegaHarborAgent(
        logs_dir=tmp_path,
        model_name="openai/gpt-6.3-astra",
        retry_incomplete_turns=True,
    )
    assert opt_in_agent._build_run_env()["OMEGA_RETRY_INCOMPLETE_TURNS"] == "1"


def test_build_run_env_disables_telemetry(tmp_path: Path) -> None:
    agent = OmegaHarborAgent(
        logs_dir=tmp_path,
        model_name="openai/gpt-5.2",
        version="1.5.0",
    )
    env = agent._build_run_env()
    assert env["OMEGA_TELEMETRY"] == "0"
    assert env["DO_NOT_TRACK"] == "1"
    assert env["OMEGA_TELEMETRY_DISABLED"] == "1"
