"""Native Harbor BaseInstalledAgent for Future AGI Omega (`omega chat`).

Runs the real shipped `@future-agi/omega` CLI (`omega chat`) directly inside the
isolated Harbor task container — zero host relays, zero research-only forks,
zero hidden solver flags — and emits native ATIF-v1.6 `trajectory.json` with
non-null `model_info`, per-turn prompt/completion/cached token counts, exact
USD cost accounting, and Apache-2.0 metadata.

Compatible with:
  - Harbor (`harbor run --agent-import-path integrations.harbor.omega_harbor_agent:OmegaHarborAgent`)
  - Terminal-Bench 2.1 & 4.1 (`leaderboard.ci.static_analysis`)
  - Hugging Face Harness Leaderboard (`harness-hub/harness-leaderboard`) + `atif-scan`
"""

from __future__ import annotations

import base64
import json
import os
import shlex
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, override

from harbor.agents.agent_auth_resolution import ModelConnectionSpec, ProviderAccess
from harbor.agents.capabilities import AgentCapabilities
from harbor.models.model_api_format import ModelApiFormat
from harbor.agents.installed.base import (
    BaseInstalledAgent,
    with_prompt_template,
)
from harbor.agents.options import InstalledAgentOptions
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext
from harbor.models.trajectories import (
    Agent,
    FinalMetrics,
    Metrics,
    Observation,
    ObservationResult,
    Step,
    ToolCall,
    Trajectory,
)
from harbor.utils.trajectory_utils import compute_model_usage, format_trajectory_json

try:
    from integrations.harbor.omega_mcp import harbor_mcp_to_omega
except ImportError:  # pragma: no cover - direct PYTHONPATH=integrations/harbor
    from omega_mcp import harbor_mcp_to_omega

OMEGA_NPM_PACKAGE = "@future-agi/omega"


def _resolve_default_omega_version() -> str:
    env_version = os.environ.get("OMEGA_VERSION", "").strip()
    if env_version:
        return env_version
    repo_root = Path(__file__).resolve().parents[2]
    for candidate in (
        repo_root / "packages" / "cli" / "package.json",
        repo_root / "package.json",
    ):
        try:
            data = json.loads(candidate.read_text(encoding="utf-8"))
            version = data.get("version")
            if isinstance(version, str) and version.strip():
                return version.strip()
        except Exception:
            continue
    return "0.0.0-dev"


OMEGA_DEFAULT_VERSION = _resolve_default_omega_version()
OMEGA_INSTALL_DIR = "/opt/omega"
OMEGA_NODE_VERSION = "v22.23.3"
ATIF_SCHEMA_VERSION = "ATIF-v1.6"
OMEGA_REPOSITORY = "https://github.com/future-agi/omega"
OMEGA_LICENSE = "Apache-2.0"

_PROVIDER_KEY_ENV: dict[str, str] = {
    "openai": "OPENAI_API_KEY",
    "anthropic": "ANTHROPIC_API_KEY",
    "openrouter": "OPENROUTER_API_KEY",
    "deepseek": "DEEPSEEK_API_KEY",
    "google": "GEMINI_API_KEY",
    "gemini": "GEMINI_API_KEY",
    "groq": "GROQ_API_KEY",
    "mistral": "MISTRAL_API_KEY",
    "xai": "XAI_API_KEY",
    "together": "TOGETHER_API_KEY",
    "fireworks": "FIREWORKS_API_KEY",
    "huggingface": "HF_TOKEN",
    "gateway": "OMEGA_MODEL_API_KEY",
}


class OmegaOptions(InstalledAgentOptions):
    """Typed Harbor agent options for OmegaHarborAgent."""

    reasoning_effort: str | None = None
    context_window: int | None = None
    max_output_tokens: int | None = None
    base_url: str | None = None
    api_key_env: str | None = None
    backend: str | None = None
    api_mode: str | None = None
    self_verify: bool = False
    retry_incomplete_turns: bool = False
    self_verify_max_rounds: int | None = None
    fusion_model: str | None = None
    fusion_mode: str | None = None
    fusion_effort: str | None = None
    fusion_max_turns: int | None = None
    fusion_base_url: str | None = None
    fusion_api_key_env: str | None = None
    node_max_old_space_mb: int = 768
    stream_idle_timeout_ms: int = 150_000
    first_byte_timeout_ms: int = 150_000
    npm_tarball_url: str | None = None
    npm_tarball_sha256: str | None = None
    local_node_tarball: str | None = None
    local_npm_tarball: str | None = None


_TASK_SKILL_SEARCH_DIRS: tuple[str, ...] = (
    "/app/.claude/skills",
    "/root/.claude/skills",
    "/workspace/.claude/skills",
)
_OMEGA_SANDBOX_HOME = "/tmp/hlb-omega-home"


def _split_provider_model(model_name: str | None) -> tuple[str | None, str]:
    if not model_name or not model_name.strip():
        return None, ""
    raw = model_name.strip()
    if "/" in raw:
        provider, rest = raw.split("/", 1)
        return provider.lower(), rest
    return None, raw


def _resolve_backend_and_model(
    model_name: str | None,
    backend_override: str | None,
    base_url: str | None,
) -> tuple[str, str]:
    """Map Harbor `-m <provider>/<model>` onto shipped `omega chat --backend --model`."""
    provider, bare_model = _split_provider_model(model_name)
    if backend_override:
        if backend_override in ("anthropic", "openai", "deepseek", "google", "groq", "mistral", "xai", "together", "fireworks", "huggingface") and provider == backend_override:
            return backend_override, bare_model
        return backend_override, model_name or bare_model
    if base_url:
        return "gateway", model_name or bare_model
    if provider in (
        "openai",
        "anthropic",
        "openrouter",
        "deepseek",
        "google",
        "groq",
        "mistral",
        "xai",
        "together",
        "fireworks",
        "huggingface",
        "ollama",
        "lmstudio",
        "gateway",
    ):
        return provider, bare_model if provider != "openrouter" else (model_name or bare_model)
    if provider == "gemini":
        return "google", bare_model
    return "gateway", model_name or bare_model


def _reconstruct_atif_from_events(
    events_path: Path,
    instruction: str,
    model_name: str,
    agent_version: str,
    reasoning_effort: str | None = None,
) -> Trajectory | None:
    """Fallback ATIF-v1.6 builder from `omega-events.jsonl` if the process exited before writing `trajectory.json`."""
    if not events_path.is_file():
        return None
    lines = [ln.removesuffix("\r") for ln in events_path.read_text(encoding="utf-8", errors="replace").split("\n")]
    session_id: str | None = None
    steps: list[Step] = [
        Step(
            step_id=1,
            timestamp=datetime.now(timezone.utc).isoformat(),
            source="user",
            message=instruction,
        )
    ]
    step_id = 1
    current_text: list[str] = []
    pending_calls: dict[str, tuple[int, ToolCall]] = {}
    step_observations: dict[int, list[ObservationResult]] = {}
    step_tool_calls: dict[int, list[ToolCall]] = {}
    total_prompt = 0
    total_completion = 0
    total_cached = 0
    total_cost = 0.0
    last_agent_idx: int | None = None

    def flush_agent(ts: str | None = None) -> int | None:
        nonlocal step_id, last_agent_idx
        text = "".join(current_text).strip()
        current_text.clear()
        if not text:
            return last_agent_idx
        step_id += 1
        steps.append(
            Step(
                step_id=step_id,
                timestamp=ts or datetime.now(timezone.utc).isoformat(),
                source="agent",
                model_name=model_name,
                reasoning_effort=reasoning_effort,
                message=text,
            )
        )
        last_agent_idx = len(steps) - 1
        return last_agent_idx

    for line in lines:
        if not line.strip():
            continue
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        if not isinstance(ev, dict):
            continue
        kind = ev.get("type")
        ts = ev.get("at") if isinstance(ev.get("at"), str) else datetime.now(timezone.utc).isoformat()
        if kind == "run.started":
            session_id = session_id or (ev.get("run_id") if isinstance(ev.get("run_id"), str) else None)
        elif kind == "model.delta":
            if isinstance(ev.get("text"), str):
                current_text.append(ev["text"])
        elif kind == "model.completed":
            flush_agent(ts)
        elif kind == "tool.started":
            idx = flush_agent(ts)
            if idx is None:
                step_id += 1
                steps.append(
                    Step(
                        step_id=step_id,
                        timestamp=ts,
                        source="agent",
                        model_name=model_name,
                        reasoning_effort=reasoning_effort,
                        message="",
                    )
                )
                idx = len(steps) - 1
                last_agent_idx = idx
            call_id = str(ev.get("call_id") or f"call_{step_id}_{len(pending_calls) + 1}")
            name = str(ev.get("name") or "unknown_tool")
            raw_in = ev.get("input")
            args = raw_in if isinstance(raw_in, dict) else ({"raw": raw_in} if raw_in is not None else {})
            tc = ToolCall(tool_call_id=call_id, function_name=name, arguments=args)
            step_tool_calls.setdefault(idx, []).append(tc)
            pending_calls[call_id] = (idx, tc)
        elif kind == "tool.finished":
            call_id = str(ev.get("call_id") or "")
            owner_idx = pending_calls.pop(call_id, (last_agent_idx, None))[0]
            if owner_idx is None:
                continue
            out = ev.get("output")
            err = ev.get("error")
            content = out if isinstance(out, str) else (json.dumps(out, ensure_ascii=False) if out is not None else "")
            if err:
                content = f"{content}\nError: {err}".strip()
            obs = ObservationResult(
                source_call_id=call_id or None,
                content=content,
                extra={"ok": bool(ev.get("ok", True))},
            )
            step_observations.setdefault(owner_idx, []).append(obs)
        elif kind == "turn.completed":
            usage = ev.get("usage") if isinstance(ev.get("usage"), dict) else {}
            p = int(usage.get("inputTokens") or 0)
            c = int(usage.get("outputTokens") or 0)
            cached = int(usage.get("cacheReadInputTokens") or 0)
            cost = float(ev.get("cost_usd") or 0.0)
            total_prompt += max(p, cached)
            total_completion += c
            total_cached += cached
            total_cost += cost
            if last_agent_idx is not None:
                steps[last_agent_idx] = steps[last_agent_idx].model_copy(
                    update={
                        "metrics": Metrics(
                            prompt_tokens=max(p, cached),
                            completion_tokens=c,
                            cached_tokens=cached,
                            cost_usd=round(cost, 10),
                        )
                    }
                )
        elif kind == "run.finished":
            out = ev.get("output")
            if isinstance(out, str) and out.strip() and last_agent_idx is None:
                current_text.append(out)
                flush_agent(ts)

    for idx, tcs in step_tool_calls.items():
        steps[idx] = steps[idx].model_copy(update={"tool_calls": tcs})
    for idx, obs_list in step_observations.items():
        steps[idx] = steps[idx].model_copy(update={"observation": Observation(results=obs_list)})

    if len(steps) < 2:
        return None

    return Trajectory(
        schema_version=ATIF_SCHEMA_VERSION,
        session_id=session_id or str(uuid.uuid4()),
        agent=Agent(
            name="omega",
            version=agent_version,
            model_name=model_name,
            extra={
                "license": OMEGA_LICENSE,
                "repository": OMEGA_REPOSITORY,
                **({"reasoning_effort": reasoning_effort} if reasoning_effort else {}),
            },
        ),
        steps=steps,
        final_metrics=FinalMetrics(
            total_prompt_tokens=total_prompt,
            total_completion_tokens=total_completion,
            total_cached_tokens=total_cached,
            total_cost_usd=round(total_cost, 10),
            total_steps=len(steps),
        ),
        extra={"license": OMEGA_LICENSE, "repository": OMEGA_REPOSITORY, "reconstructed_from_events": True},
    )


class OmegaHarborAgent(BaseInstalledAgent):
    """Native Harbor BaseInstalledAgent running shipped `omega chat` inside the task sandbox."""

    options_model = OmegaOptions
    capabilities = AgentCapabilities(
        atif=True,
        base_url=True,
        reasoning_effort=True,
        skills=True,
        mcp_servers=True,
    )
    MODEL_CONNECTION = ModelConnectionSpec(
        default_provider="gateway",
        agent_provider_access=ProviderAccess(
            api_key_candidate_names=["OMEGA_MODEL_API_KEY", "OPENROUTER_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"],
            base_url_candidate_names=["OMEGA_MODEL_BASE_URL", "OPENAI_BASE_URL"],
        ),
        supported_api_formats=[
            ModelApiFormat.OPENAI_CHAT_COMPLETIONS,
            ModelApiFormat.ANTHROPIC_MESSAGES,
        ],
        api_key_destination_names={"default": "OMEGA_MODEL_API_KEY"},
        base_url_destination_names={"default": "OMEGA_MODEL_BASE_URL"},
    )

    def __init__(
        self,
        logs_dir: Path,
        model_name: str | None = None,
        version: str | None = None,
        reasoning_effort: str | None = None,
        context_window: int | None = None,
        max_output_tokens: int | None = None,
        base_url: str | None = None,
        api_key_env: str | None = None,
        backend: str | None = None,
        api_mode: str | None = None,
        self_verify: bool = False,
        self_verify_max_rounds: int | None = None,
        fusion_model: str | None = None,
        fusion_mode: str | None = None,
        fusion_effort: str | None = None,
        fusion_max_turns: int | None = None,
        fusion_base_url: str | None = None,
        fusion_api_key_env: str | None = None,
        node_max_old_space_mb: int = 768,
        stream_idle_timeout_ms: int = 150_000,
        first_byte_timeout_ms: int = 150_000,
        retry_incomplete_turns: bool = False,
        npm_tarball_url: str | None = None,
        npm_tarball_sha256: str | None = None,
        local_node_tarball: str | None = None,
        local_npm_tarball: str | None = None,
        *args: Any,
        **kwargs: Any,
    ) -> None:
        super().__init__(
            logs_dir=logs_dir,
            model_name=model_name,
            version=version or OMEGA_DEFAULT_VERSION,
            reasoning_effort=reasoning_effort,
            context_window=context_window,
            max_output_tokens=max_output_tokens,
            base_url=base_url,
            api_key_env=api_key_env,
            backend=backend,
            api_mode=api_mode,
            self_verify=self_verify,
            self_verify_max_rounds=self_verify_max_rounds,
            fusion_model=fusion_model,
            fusion_mode=fusion_mode,
            fusion_effort=fusion_effort,
            fusion_max_turns=fusion_max_turns,
            fusion_base_url=fusion_base_url,
            fusion_api_key_env=fusion_api_key_env,
            node_max_old_space_mb=node_max_old_space_mb,
            stream_idle_timeout_ms=stream_idle_timeout_ms,
            first_byte_timeout_ms=first_byte_timeout_ms,
            retry_incomplete_turns=retry_incomplete_turns,
            npm_tarball_url=npm_tarball_url,
            npm_tarball_sha256=npm_tarball_sha256,
            local_node_tarball=local_node_tarball,
            local_npm_tarball=local_npm_tarball,
            *args,
            **kwargs,
        )
        self._reasoning_effort = reasoning_effort
        self._context_window = context_window
        self._max_output_tokens = max_output_tokens
        self._base_url = base_url
        self._api_key_env = api_key_env
        self._backend = backend
        self._api_mode = api_mode
        self._self_verify = bool(self_verify)
        self._self_verify_max_rounds = self_verify_max_rounds
        self._fusion_model = fusion_model
        self._fusion_mode = fusion_mode
        self._fusion_effort = fusion_effort
        self._fusion_max_turns = fusion_max_turns
        self._fusion_base_url = fusion_base_url
        self._fusion_api_key_env = fusion_api_key_env
        self._node_max_old_space_mb = int(node_max_old_space_mb)
        self._stream_idle_timeout_ms = int(stream_idle_timeout_ms)
        self._first_byte_timeout_ms = int(first_byte_timeout_ms)
        self._retry_incomplete_turns = bool(retry_incomplete_turns)
        self._npm_tarball_url = npm_tarball_url
        self._npm_tarball_sha256 = npm_tarball_sha256
        self._local_node_tarball = local_node_tarball
        self._local_npm_tarball = local_npm_tarball
        self._last_instruction: str = ""

        if self._fusion_model:
            resolved_backend, _ = _resolve_backend_and_model(self.model_name, self._backend, self._base_url)
            if not self._fusion_base_url and resolved_backend != "gateway":
                raise ValueError(
                    "fusion_model requires an explicit fusion_base_url (or a gateway primary backend)"
                )

    @staticmethod
    @override
    def name() -> str:
        return "omega"

    @override
    def version(self) -> str | None:
        return self._version or OMEGA_DEFAULT_VERSION

    @override
    def get_version_command(self) -> str | None:
        return f"PATH={OMEGA_INSTALL_DIR}/node/bin:{OMEGA_INSTALL_DIR}/node_modules/.bin:$PATH omega --version"

    @override
    async def install(self, environment: BaseEnvironment) -> None:
        """Install Node 22 LTS + shipped `@future-agi/omega` directly inside the sandbox container."""
        await self.exec_as_root(environment, f"mkdir -p {OMEGA_INSTALL_DIR}")

        # Fast-path upload from host-cached tarballs (immune to EOL apt-get 404s like Debian Bullseye).
        used_local_node = False
        if self._local_node_tarball and Path(self._local_node_tarball).is_file():
            # Only use glibc tarball on non-musl containers
            musl_check = await self.exec_as_root(
                environment,
                "if ldd --version 2>&1 | grep -qi musl || [ -f /etc/alpine-release ]; then echo musl; else echo glibc; fi",
            )
            if "musl" not in (musl_check.stdout or ""):
                await environment.upload_file(self._local_node_tarball, f"{OMEGA_INSTALL_DIR}/node.tar.gz")
                node_install = (
                    f"[ -x {OMEGA_INSTALL_DIR}/node/bin/node ] || {{ "
                    f"tmp=$(mktemp -d) && tar -xzf {OMEGA_INSTALL_DIR}/node.tar.gz -C \"$tmp\" "
                    f"&& rm -rf {OMEGA_INSTALL_DIR}/node && mv \"$tmp\"/node-* {OMEGA_INSTALL_DIR}/node "
                    f"&& rm -rf \"$tmp\" {OMEGA_INSTALL_DIR}/node.tar.gz; }}"
                )
                used_local_node = True

        used_local_pkg = False
        if self._local_npm_tarball and Path(self._local_npm_tarball).is_file():
            await environment.upload_file(self._local_npm_tarball, f"{OMEGA_INSTALL_DIR}/omega.tgz")
            sha_check = (
                f"echo '{self._npm_tarball_sha256}  {OMEGA_INSTALL_DIR}/omega.tgz' | sha256sum -c - && "
                if self._npm_tarball_sha256
                else ""
            )
            pkg_install = (
                f"cd {OMEGA_INSTALL_DIR} && "
                f"{sha_check}"
                f"PATH={OMEGA_INSTALL_DIR}/node/bin:$PATH npm install --omit=dev --no-audit --no-fund {OMEGA_INSTALL_DIR}/omega.tgz && "
                f"rm -f {OMEGA_INSTALL_DIR}/omega.tgz"
            )
            used_local_pkg = True

        if not (used_local_node and used_local_pkg):
            try:
                await self.ensure_system_dependencies(environment, ["curl", "tar", "bash", "coreutils"])
            except Exception:
                # Some EOL distro images (e.g. Debian Bullseye) fail apt-get update on archived repos;
                # continue if curl/wget/tar already exist in the image.
                pass

        version = self.version() or OMEGA_DEFAULT_VERSION
        if not used_local_node:
            node_install = (
                f"mkdir -p {OMEGA_INSTALL_DIR} && "
                f"[ -x {OMEGA_INSTALL_DIR}/node/bin/node ] || {{ "
                f"build=node-{OMEGA_NODE_VERSION}-linux-x64; "
                f"if ldd --version 2>&1 | grep -qi musl || [ -f /etc/alpine-release ]; then build=$build-musl; fi; "
                f"tmp=$(mktemp -d) && curl -fsSL --retry 2 https://nodejs.org/dist/{OMEGA_NODE_VERSION}/$build.tar.gz "
                f"| tar -xz -C \"$tmp\" && rm -rf {OMEGA_INSTALL_DIR}/node && mv \"$tmp/$build\" {OMEGA_INSTALL_DIR}/node && rm -rf \"$tmp\"; }}"
            )

        if not used_local_pkg:
            if self._npm_tarball_url:
                sha_check = (
                    f"echo '{self._npm_tarball_sha256}  {OMEGA_INSTALL_DIR}/omega.tgz' | sha256sum -c - && "
                    if self._npm_tarball_sha256
                    else ""
                )
                pkg_install = (
                    f"cd {OMEGA_INSTALL_DIR} && "
                    f"curl -fsSL --retry 2 -o {OMEGA_INSTALL_DIR}/omega.tgz {shlex.quote(self._npm_tarball_url)} && "
                    f"{sha_check}"
                    f"PATH={OMEGA_INSTALL_DIR}/node/bin:$PATH npm install --omit=dev --no-audit --no-fund {OMEGA_INSTALL_DIR}/omega.tgz && "
                    f"rm -f {OMEGA_INSTALL_DIR}/omega.tgz"
                )
            else:
                pkg_spec = shlex.quote(f"{OMEGA_NPM_PACKAGE}@{version}")
                pkg_install = (
                    f"cd {OMEGA_INSTALL_DIR} && "
                    f"PATH={OMEGA_INSTALL_DIR}/node/bin:$PATH npm install --omit=dev --no-audit --no-fund {pkg_spec}"
                )

        await self.exec_as_root(environment, f"{node_install} && {pkg_install}")
        if environment.default_user is not None:
            user = shlex.quote(str(environment.default_user))
            await self.exec_as_root(environment, f"chown -R {user} {OMEGA_INSTALL_DIR}")

    def _build_run_env(self) -> dict[str, str]:
        """Collect official provider credentials and model limits for the sandbox process."""
        env: dict[str, str] = {
            "PATH": f"{OMEGA_INSTALL_DIR}/node/bin:{OMEGA_INSTALL_DIR}/node_modules/.bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
            "OMEGA_TELEMETRY": "0",
            "DO_NOT_TRACK": "1",
            "OMEGA_TELEMETRY_DISABLED": "1",
            "OMEGA_NO_UPDATE_CHECK": "1",
            "OMEGA_HOME": _OMEGA_SANDBOX_HOME,
            "OMEGA_CHAT_STATE_DIR": _OMEGA_SANDBOX_HOME,
            "NODE_OPTIONS": f"--max-old-space-size={self._node_max_old_space_mb}",
            "OMEGA_MODEL_STREAM_IDLE_TIMEOUT_MS": str(self._stream_idle_timeout_ms),
            "OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS": str(self._first_byte_timeout_ms),
            "OMEGA_STREAM_IDLE_TIMEOUT_MS": str(self._stream_idle_timeout_ms),
            "OMEGA_FIRST_BYTE_TIMEOUT_MS": str(self._first_byte_timeout_ms),
        }
        provider, _ = _split_provider_model(self.model_name)
        backend, _ = _resolve_backend_and_model(self.model_name, self._backend, self._base_url)

        key_candidates = [self._api_key_env] if self._api_key_env else []
        if provider and provider in _PROVIDER_KEY_ENV:
            key_candidates.append(_PROVIDER_KEY_ENV[provider])
        if backend in _PROVIDER_KEY_ENV:
            key_candidates.append(_PROVIDER_KEY_ENV[backend])
        key_candidates.extend(["OMEGA_MODEL_API_KEY", "OPENROUTER_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"])

        resolved_key: str | None = None
        for var in key_candidates:
            if not var:
                continue
            val = os.environ.get(var)
            if val:
                env[var] = val
                if resolved_key is None:
                    resolved_key = val

        if backend == "gateway":
            if resolved_key:
                env["OMEGA_MODEL_API_KEY"] = resolved_key
            base_url = self._base_url or os.environ.get("OMEGA_MODEL_BASE_URL") or os.environ.get("OPENAI_BASE_URL")
            if base_url:
                env["OMEGA_MODEL_BASE_URL"] = base_url
        elif backend == "anthropic":
            if resolved_key:
                env["ANTHROPIC_API_KEY"] = resolved_key
            base_url = self._base_url or os.environ.get("ANTHROPIC_BASE_URL") or os.environ.get("OMEGA_MODEL_BASE_URL")
            if base_url:
                env["ANTHROPIC_BASE_URL"] = base_url
                env["OMEGA_MODEL_BASE_URL"] = base_url

        if self._context_window:
            env["OMEGA_CONTEXT_WINDOW"] = str(self._context_window)
            env["OMEGA_MODEL_CONTEXT_WINDOW"] = str(self._context_window)
        if self._max_output_tokens:
            env["OMEGA_MAX_OUTPUT_TOKENS"] = str(self._max_output_tokens)
        if self._reasoning_effort:
            env["OMEGA_REASONING_EFFORT"] = self._reasoning_effort
        if self._api_mode:
            env["OMEGA_OPENAI_API_MODE"] = self._api_mode
        if self._self_verify:
            env["OMEGA_SELF_VERIFY"] = "1"
        if self._self_verify_max_rounds is not None:
            env["OMEGA_SELF_VERIFY_MAX_ROUNDS"] = str(self._self_verify_max_rounds)
        if self._retry_incomplete_turns:
            env["OMEGA_RETRY_INCOMPLETE_TURNS"] = "1"
        if self._fusion_model:
            env["OMEGA_FUSION_MODEL"] = self._fusion_model
        if self._fusion_mode:
            env["OMEGA_FUSION_MODE"] = self._fusion_mode
        if self._fusion_effort:
            env["OMEGA_FUSION_EFFORT"] = self._fusion_effort
        if self._fusion_max_turns is not None:
            env["OMEGA_FUSION_MAX_TURNS"] = str(self._fusion_max_turns)
        if self._fusion_base_url:
            env["OMEGA_FUSION_BASE_URL"] = self._fusion_base_url
        if self._fusion_api_key_env:
            fusion_key = os.environ.get(self._fusion_api_key_env)
            if fusion_key:
                env["OMEGA_FUSION_API_KEY"] = fusion_key
        elif self._fusion_model:
            fusion_key = os.environ.get("OMEGA_FUSION_API_KEY")
            if fusion_key:
                env["OMEGA_FUSION_API_KEY"] = fusion_key

        return env

    def build_run_command(self, instruction: str) -> str:
        """Build the exact shipped `omega chat` command executed inside the task container."""
        backend, model_arg = _resolve_backend_and_model(self.model_name, self._backend, self._base_url)
        logs_posix = self.environment_logs_dir.as_posix()
        atif_remote = f"{logs_posix}/trajectory.json"
        events_remote = f"{logs_posix}/omega-events.jsonl"
        stderr_remote = f"{logs_posix}/omega-stderr.txt"

        argv = [
            "omega",
            "chat",
            "--backend",
            backend,
            "--model",
            model_arg,
            "--trust-directory",
            "trusted",
            "--dangerously-allow-all-tools",
            "--no-tui",
            "--no-onboarding",
            "--no-learning",
            "--atif-path",
            atif_remote,
            "--json",
            "--events",
        ]
        if self._reasoning_effort:
            argv.extend(["--effort", self._reasoning_effort])
        if self._context_window:
            argv.extend(["--context-window", str(self._context_window)])
        if self._max_output_tokens:
            argv.extend(["--max-output-tokens", str(self._max_output_tokens)])
        if self._api_mode:
            argv.extend(["--api-mode", self._api_mode])
        if self._self_verify:
            argv.append("--self-verify")
        if self._fusion_model:
            argv.extend(["--fusion-model", self._fusion_model])
        if self._fusion_mode:
            argv.extend(["--fusion-mode", self._fusion_mode])
        if self._fusion_effort:
            argv.extend(["--fusion-effort", self._fusion_effort])
        if self._fusion_max_turns is not None:
            argv.extend(["--fusion-max-turns", str(self._fusion_max_turns)])

        prompt_remote = f"{_OMEGA_SANDBOX_HOME}/prompt.txt"
        argv.extend(["--prompt-file", prompt_remote])
        encoded_prompt = base64.b64encode(instruction.encode("utf-8")).decode("ascii")
        write_prompt = (
            f"mkdir -p {shlex.quote(_OMEGA_SANDBOX_HOME)} && "
            f"printf '%s' {shlex.quote(encoded_prompt)} | base64 -d > {shlex.quote(prompt_remote)} && "
            f"chmod 600 {shlex.quote(prompt_remote)}"
        )
        cmd = " ".join(shlex.quote(tok) for tok in argv)
        return f"{write_prompt} && {cmd} > {shlex.quote(events_remote)} 2> {shlex.quote(stderr_remote)}"

    def _build_skills_sync_command(self) -> str:
        """Dereference any container task skills (`SKILL.md` folders) into `~/.omega/skills` and `$OMEGA_HOME/skills`."""
        candidate_dirs: list[str] = []
        skills_dir = getattr(self, "skills_dir", None)
        if isinstance(skills_dir, str) and skills_dir.strip():
            candidate_dirs.append(skills_dir.strip())
        for d in _TASK_SKILL_SEARCH_DIRS:
            if d not in candidate_dirs:
                candidate_dirs.append(d)
        quoted_dirs = " ".join(shlex.quote(d) for d in candidate_dirs)
        return (
            f"mkdir -p \"$HOME/.omega/skills\" {shlex.quote(f'{_OMEGA_SANDBOX_HOME}/skills')} && "
            f"for sroot in {quoted_dirs}; do "
            f"  [ -d \"$sroot\" ] || continue; "
            f"  find -L \"$sroot\" -mindepth 1 -maxdepth 3 -name SKILL.md -type f 2>/dev/null | "
            f"  while IFS= read -r sm; do "
            f"    sd=$(dirname \"$sm\"); bn=$(basename \"$sd\"); "
            f"    [ -n \"$bn\" ] && [ \"$bn\" != \".\" ] && [ \"$bn\" != \"/\" ] || continue; "
            f"    rm -rf \"$HOME/.omega/skills/$bn\" {shlex.quote(f'{_OMEGA_SANDBOX_HOME}/skills')}/\"$bn\"; "
            f"    cp -rL \"$sd\" \"$HOME/.omega/skills/$bn\" 2>/dev/null || true; "
            f"    cp -rL \"$sd\" {shlex.quote(f'{_OMEGA_SANDBOX_HOME}/skills')}/\"$bn\" 2>/dev/null || true; "
            f"  done; "
            f"done; true"
        )

    def _build_mcp_config_command(self) -> str | None:
        """Translate Harbor `mcp_servers` into `$OMEGA_HOME/config.json` (`chat.mcpServers`)."""
        servers = harbor_mcp_to_omega(getattr(self, "mcp_servers", None))
        if not servers:
            return None
        payload = json.dumps({"chat": {"mcpServers": servers}}, ensure_ascii=False)
        cfg_path = f"{_OMEGA_SANDBOX_HOME}/config.json"
        return (
            f"mkdir -p {shlex.quote(_OMEGA_SANDBOX_HOME)} && "
            f"printf '%s\\n' {shlex.quote(payload)} > {shlex.quote(cfg_path)}"
        )

    @override
    @with_prompt_template
    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        self._last_instruction = instruction
        run_env = self._build_run_env()
        # Sync native Harbor task skills and MCP servers cleanly before launching `omega chat`.
        try:
            await self.exec_as_agent(environment, command=self._build_skills_sync_command(), env=run_env)
        except Exception:
            pass
        mcp_cmd = self._build_mcp_config_command()
        if mcp_cmd is not None:
            await self.exec_as_agent(environment, command=mcp_cmd, env=run_env)
        command = self.build_run_command(instruction)
        try:
            await self.exec_as_agent(environment, command=command, env=run_env)
        finally:
            self.populate_context_post_run(context)

    def populate_context_post_run(self, context: AgentContext) -> None:
        """Load/validate ATIF-v1.6 `trajectory.json` and populate Harbor AgentContext metrics."""
        traj_path = self.logs_dir / "trajectory.json"
        events_path = self.logs_dir / "omega-events.jsonl"
        trajectory: Trajectory | None = None

        if traj_path.is_file() and traj_path.stat().st_size > 0:
            try:
                raw = json.loads(traj_path.read_text(encoding="utf-8"))
                trajectory = Trajectory.model_validate(raw)
            except Exception:
                trajectory = None
        if trajectory is None and events_path.is_file():
            trajectory = _reconstruct_atif_from_events(
                events_path=events_path,
                instruction=self._last_instruction,
                model_name=self.model_name or "unknown",
                agent_version=self.version() or OMEGA_DEFAULT_VERSION,
                reasoning_effort=self._reasoning_effort,
            )

        if trajectory is None:
            return

        traj_path.write_text(
            format_trajectory_json(trajectory.to_json_dict()),
            encoding="utf-8",
        )

        fm = trajectory.final_metrics
        if fm is not None:
            context.n_input_tokens = fm.total_prompt_tokens or 0
            context.n_output_tokens = fm.total_completion_tokens or 0
            context.n_cache_tokens = fm.total_cached_tokens or 0
            context.cost_usd = fm.total_cost_usd if fm.total_cost_usd is not None else 0.0
        else:
            prompt_sum = sum((s.metrics.prompt_tokens or 0) for s in trajectory.steps if s.metrics)
            comp_sum = sum((s.metrics.completion_tokens or 0) for s in trajectory.steps if s.metrics)
            cache_sum = sum((s.metrics.cached_tokens or 0) for s in trajectory.steps if s.metrics)
            cost_sum = sum((s.metrics.cost_usd or 0.0) for s in trajectory.steps if s.metrics)
            context.n_input_tokens = prompt_sum
            context.n_output_tokens = comp_sum
            context.n_cache_tokens = cache_sum
            context.cost_usd = round(cost_sum, 10)

        model_usage = compute_model_usage(trajectory)
        if model_usage:
            context.model_usage = model_usage

        context.metadata = {
            **(context.metadata or {}),
            "atif_schema_version": trajectory.schema_version,
            "license": OMEGA_LICENSE,
            "repository": OMEGA_REPOSITORY,
            "omega_version": self.version() or OMEGA_DEFAULT_VERSION,
            "total_steps": len(trajectory.steps),
        }
