"""Fast unit tests for OmegaHarborAgent environment configuration."""

from __future__ import annotations

import importlib
import sys
import types
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))


def _load_omega_harbor_agent_module() -> types.ModuleType:
    """Import omega_harbor_agent, stubbing optional harbor dependencies when absent."""
    try:
        return importlib.import_module("integrations.harbor.omega_harbor_agent")
    except ModuleNotFoundError as exc:
        if exc.name != "harbor" and not str(exc.name).startswith("harbor."):
            raise

    # Minimal stubs so unit tests run in environments without the harbor package.
    def _ensure_pkg(name: str) -> types.ModuleType:
        mod = sys.modules.get(name)
        if mod is None:
            mod = types.ModuleType(name)
            sys.modules[name] = mod
        return mod

    _ensure_pkg("harbor")
    _ensure_pkg("harbor.agents")
    auth_mod = _ensure_pkg("harbor.agents.agent_auth_resolution")
    auth_mod.ModelConnectionSpec = lambda **kw: kw
    auth_mod.ProviderAccess = lambda **kw: kw

    cap_mod = _ensure_pkg("harbor.agents.capabilities")
    cap_mod.AgentCapabilities = lambda **kw: kw

    _ensure_pkg("harbor.models")
    fmt_mod = _ensure_pkg("harbor.models.model_api_format")

    class _ModelApiFormat:
        OPENAI_CHAT_COMPLETIONS = "openai_chat_completions"
        ANTHROPIC_MESSAGES = "anthropic_messages"

    fmt_mod.ModelApiFormat = _ModelApiFormat

    _ensure_pkg("harbor.agents.installed")
    base_mod = _ensure_pkg("harbor.agents.installed.base")

    class _BaseInstalledAgent:
        def __init__(self, logs_dir: Path, model_name: str | None = None, version: str | None = None, **kwargs: object) -> None:
            self.logs_dir = logs_dir
            self.model_name = model_name
            self._version = version

    base_mod.BaseInstalledAgent = _BaseInstalledAgent
    base_mod.with_prompt_template = lambda fn: fn

    opt_mod = _ensure_pkg("harbor.agents.options")
    opt_mod.InstalledAgentOptions = type("InstalledAgentOptions", (), {})

    _ensure_pkg("harbor.environments")
    env_mod = _ensure_pkg("harbor.environments.base")
    env_mod.BaseEnvironment = object

    _ensure_pkg("harbor.models.agent")
    ctx_mod = _ensure_pkg("harbor.models.agent.context")
    ctx_mod.AgentContext = object

    traj_mod = _ensure_pkg("harbor.models.trajectories")
    for cls_name in ("Agent", "FinalMetrics", "Metrics", "Observation", "ObservationResult", "Step", "ToolCall", "Trajectory"):
        setattr(traj_mod, cls_name, object)

    _ensure_pkg("harbor.utils")
    utils_mod = _ensure_pkg("harbor.utils.trajectory_utils")
    utils_mod.compute_model_usage = lambda *a, **kw: {}
    utils_mod.format_trajectory_json = lambda *a, **kw: "{}"

    return importlib.import_module("integrations.harbor.omega_harbor_agent")


def test_build_run_env_disables_telemetry(tmp_path: Path) -> None:
    mod = _load_omega_harbor_agent_module()
    agent = mod.OmegaHarborAgent(
        logs_dir=tmp_path,
        model_name="openai/gpt-5.2",
        version="1.5.0",
    )
    env = agent._build_run_env()
    assert env["OMEGA_TELEMETRY"] == "0"
    assert env["DO_NOT_TRACK"] == "1"
