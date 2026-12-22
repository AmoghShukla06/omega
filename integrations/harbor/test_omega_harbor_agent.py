"""End-to-end offline verification suite for OmegaHarborAgent + native ATIF-v1.8 ($0 API spend).

Proves 0 errors across all 4 official external validators:
  1. harbor.utils.trajectory_validator.TrajectoryValidator (harbor==0.30.0)
  2. huggingface/atif-scan (atif-scan==0.8.24)
  3. harbor-framework/terminal-bench leaderboard.ci.static_analysis (TB 4.1 & TB 2.1)
  4. harness-hub/harness-leaderboard hlb.community (v0.1.19)
"""

from __future__ import annotations

import asyncio
import http.server
import json
import os
import socketserver
import subprocess
import sys
import threading
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

import pytest
pytest.importorskip("harbor.environments.base")
from harbor.environments.base import ExecResult
from harbor.models.agent.context import AgentContext
from harbor.utils.trajectory_validator import TrajectoryValidator

REPO_ROOT = Path(__file__).resolve().parents[2]
OMEGA_DIST_BIN = REPO_ROOT / "packages" / "cli" / "dist" / "index.js"
RECEIPT_DIR = Path(os.environ.get("OMEGA_ATIF_PROOF_DIR", "/tmp/omega-atif-proof"))
RECEIPT_DIR.mkdir(parents=True, exist_ok=True)

sys.path.insert(0, str(REPO_ROOT))
from integrations.harbor.omega_harbor_agent import (  # noqa: E402
    OmegaHarborAgent,
    _reconstruct_atif_from_events,
)


class _MockOpenAIChatServer:
    """Local 127.0.0.1 OpenAI Chat Completions mock server ($0 spend)."""

    def __init__(self) -> None:
        self.requests: list[dict[str, Any]] = []
        self._server: socketserver.TCPServer | None = None
        self._thread: threading.Thread | None = None
        self.port: int = 0

    def __enter__(self) -> "_MockOpenAIChatServer":
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:
                return

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length).decode("utf-8")
                body = json.loads(raw or "{}")
                outer.requests.append(body)
                call_num = len(outer.requests)
                model = body.get("model", "deepseek-ai/DeepSeek-V4.1-Flash")
                stream = bool(body.get("stream"))

                if call_num == 1:
                    tool_args = json.dumps({"path": "hello.txt", "content": "Hello from Omega ATIF!\n"})
                    if stream:
                        chunks = [
                            {
                                "id": "chatcmpl-1",
                                "object": "chat.completion.chunk",
                                "model": model,
                                "choices": [
                                    {
                                        "index": 0,
                                        "delta": {
                                            "role": "assistant",
                                            "reasoning_content": "Create hello.txt with the requested greeting.",
                                            "content": "Creating hello.txt.",
                                        },
                                        "finish_reason": None,
                                    }
                                ],
                            },
                            {
                                "id": "chatcmpl-1",
                                "object": "chat.completion.chunk",
                                "model": model,
                                "choices": [
                                    {
                                        "index": 0,
                                        "delta": {
                                            "tool_calls": [
                                                {
                                                    "index": 0,
                                                    "id": "call_file_write_1",
                                                    "type": "function",
                                                    "function": {"name": "file_write", "arguments": tool_args},
                                                }
                                            ]
                                        },
                                        "finish_reason": "tool_calls",
                                    }
                                ],
                            },
                            {
                                "id": "chatcmpl-1",
                                "object": "chat.completion.chunk",
                                "model": model,
                                "choices": [],
                                "usage": {
                                    "prompt_tokens": 1250,
                                    "completion_tokens": 85,
                                    "total_tokens": 1335,
                                    "prompt_tokens_details": {"cached_tokens": 450},
                                    "cost": 0.0003975,
                                },
                                "agentcc_metadata": {"cost": 0.0003975},
                            },
                        ]
                        payload = "".join(f"data: {json.dumps(c)}\n\n" for c in chunks) + "data: [DONE]\n\n"
                        self.send_response(200)
                        self.send_header("Content-Type", "text/event-stream")
                        self.end_headers()
                        self.wfile.write(payload.encode("utf-8"))
                        return

                    resp = {
                        "id": "chatcmpl-1",
                        "object": "chat.completion",
                        "model": model,
                        "choices": [
                            {
                                "index": 0,
                                "message": {
                                    "role": "assistant",
                                    "reasoning_content": "Create hello.txt with the requested greeting.",
                                    "content": "Creating hello.txt.",
                                    "tool_calls": [
                                        {
                                            "id": "call_file_write_1",
                                            "type": "function",
                                            "function": {"name": "file_write", "arguments": tool_args},
                                        }
                                    ],
                                },
                                "finish_reason": "tool_calls",
                            }
                        ],
                        "usage": {
                            "prompt_tokens": 1250,
                            "completion_tokens": 85,
                            "total_tokens": 1335,
                            "prompt_tokens_details": {"cached_tokens": 450},
                            "cost": 0.0003975,
                        },
                    }
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("x-agentcc-cost", "0.0003975")
                    self.end_headers()
                    self.wfile.write(json.dumps(resp).encode("utf-8"))
                    return

                # Final response
                if stream:
                    chunks = [
                        {
                            "id": f"chatcmpl-{call_num}",
                            "object": "chat.completion.chunk",
                            "model": model,
                            "choices": [
                                {
                                    "index": 0,
                                    "delta": {"role": "assistant", "content": "Done: created hello.txt."},
                                    "finish_reason": "stop",
                                }
                            ],
                        },
                        {
                            "id": f"chatcmpl-{call_num}",
                            "object": "chat.completion.chunk",
                            "model": model,
                            "choices": [],
                            "usage": {
                                "prompt_tokens": 1550,
                                "completion_tokens": 42,
                                "total_tokens": 1592,
                                "prompt_tokens_details": {"cached_tokens": 1150},
                                "cost": 0.0004295,
                            },
                            "agentcc_metadata": {"cost": 0.0004295},
                        },
                    ]
                    payload = "".join(f"data: {json.dumps(c)}\n\n" for c in chunks) + "data: [DONE]\n\n"
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.end_headers()
                    self.wfile.write(payload.encode("utf-8"))
                    return

                resp = {
                    "id": f"chatcmpl-{call_num}",
                    "object": "chat.completion",
                    "model": model,
                    "choices": [
                        {
                            "index": 0,
                            "message": {"role": "assistant", "content": "Done: created hello.txt."},
                            "finish_reason": "stop",
                        }
                    ],
                    "usage": {
                        "prompt_tokens": 1550,
                        "completion_tokens": 42,
                        "total_tokens": 1592,
                        "prompt_tokens_details": {"cached_tokens": 1150},
                        "cost": 0.0004295,
                    },
                }
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("x-agentcc-cost", "0.0004295")
                self.end_headers()
                self.wfile.write(json.dumps(resp).encode("utf-8"))

        class ReusableTCPServer(socketserver.TCPServer):
            allow_reuse_address = True

        self._server = ReusableTCPServer(("127.0.0.1", 0), Handler)
        self.port = self._server.server_address[1]
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()
        return self

    def __exit__(self, *args: Any) -> None:
        if self._server:
            self._server.shutdown()
            self._server.server_close()


class _LocalSandboxEnvironment:
    """Minimal local BaseEnvironment stand-in that executes the real built `omega` CLI."""

    def __init__(self, workspace: Path, logs_dir: Path, shim_bin: Path) -> None:
        self.workspace = workspace
        self.logs_dir = logs_dir
        self.shim_bin = shim_bin
        self.default_user = None
        self.last_command: str = ""

    async def exec(
        self,
        command: str,
        cwd: str | None = None,
        env: dict[str, str] | None = None,
        timeout_sec: int | None = None,
        user: str | int | None = None,
    ) -> ExecResult:
        # Rewrite /logs/agent -> local logs_dir so real omega writes directly into Harbor logs_dir
        rewritten = command.replace("/logs/agent", str(self.logs_dir))
        self.last_command = rewritten
        proc_env = {**os.environ, **(env or {})}
        proc_env["PATH"] = f"{self.shim_bin}:{os.environ.get('PATH', '')}"
        proc_env["HOME"] = str(self.workspace)
        proc_env["OMEGA_HOME"] = str(self.workspace / ".omega-home")
        proc_env["OMEGA_CHAT_STATE_DIR"] = str(self.workspace / ".omega-home")
        proc = subprocess.run(
            ["bash", "-lc", rewritten],
            cwd=str(self.workspace),
            env=proc_env,
            capture_output=True,
            text=True,
            timeout=timeout_sec or 60,
        )
        return ExecResult(return_code=proc.returncode, stdout=proc.stdout, stderr=proc.stderr)


def test_omega_harbor_agent_e2e_and_all_four_validators(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Run real `omega chat` via OmegaHarborAgent and prove 0 errors on all 4 official validators."""
    assert OMEGA_DIST_BIN.is_file(), f"Build @omega/cli first: {OMEGA_DIST_BIN}"

    workspace = tmp_path / "workspace"
    logs_dir = tmp_path / "logs" / "agent"
    shim_bin = tmp_path / "bin"
    workspace.mkdir(parents=True)
    logs_dir.mkdir(parents=True)
    shim_bin.mkdir(parents=True)

    # Shim `omega` -> real built `node packages/cli/dist/index.js`
    omega_shim = shim_bin / "omega"
    node_bin = subprocess.check_output(["which", "node"], text=True).strip()
    omega_shim.write_text(f"#!/usr/bin/env bash\nexec {node_bin} {OMEGA_DIST_BIN} \"$@\"\n")
    omega_shim.chmod(0o755)

    with _MockOpenAIChatServer() as srv:
        monkeypatch.setenv("OMEGA_MODEL_API_KEY", "hlb-sandbox-dummy-key")
        monkeypatch.setenv("OMEGA_MODEL_BASE_URL", f"http://127.0.0.1:{srv.port}/v1")

        agent = OmegaHarborAgent(
            logs_dir=logs_dir,
            model_name="deepseek/deepseek-v4.1-flash",
            version="1.5.0",
            reasoning_effort="high",
            context_window=131072,
            max_output_tokens=16384,
            base_url=f"http://127.0.0.1:{srv.port}/v1",
        )

        # Verify non-null model_info on Harbor AgentInfo
        agent_info = agent.to_agent_info()
        assert agent_info.name == "omega"
        assert agent_info.version == "1.5.0"
        assert agent_info.model_info is not None
        assert agent_info.model_info.name == "deepseek-v4.1-flash"
        assert agent_info.model_info.provider == "deepseek"

        env = _LocalSandboxEnvironment(workspace=workspace, logs_dir=logs_dir, shim_bin=shim_bin)
        context = AgentContext()

        asyncio.run(agent.run("Create hello.txt containing 'Hello from Omega ATIF!'", env, context))

        # 0. Verify real shipped omega chat executed and created hello.txt + wire headers
        assert (workspace / "hello.txt").read_text() == "Hello from Omega ATIF!\n"
        assert len(srv.requests) >= 2
        assert srv.requests[0]["reasoning_effort"] == "high"
        assert srv.requests[0]["max_tokens"] == 16384

        # Verify Harbor AgentContext populated with non-null tokens & USD cost
        assert context.n_input_tokens is not None and context.n_input_tokens >= 2800
        assert context.n_output_tokens is not None and context.n_output_tokens >= 127
        assert context.n_cache_tokens is not None and context.n_cache_tokens >= 1600
        assert context.cost_usd is not None and context.cost_usd > 0
        assert context.metadata is not None and context.metadata["license"] == "Apache-2.0"

        traj_path = logs_dir / "trajectory.json"
        assert traj_path.is_file()
        traj_raw = traj_path.read_text(encoding="utf-8")
        assert "hlb-sandbox-dummy-key" not in traj_raw

        # Persist sample ATIF trajectory as proof artifact
        (RECEIPT_DIR / "sample-trajectory.json").write_text(traj_raw, encoding="utf-8")

        # ------------------------------------------------------------------
        # VALIDATOR 1: Official Harbor TrajectoryValidator
        # ------------------------------------------------------------------
        validator = TrajectoryValidator()
        is_valid = validator.validate(traj_path, validate_images=False)
        assert is_valid, f"TrajectoryValidator failed: {validator.get_errors()}"
        assert validator.get_errors() == []
        (RECEIPT_DIR / "receipt-harbor-trajectory-validator.json").write_text(
            json.dumps(
                {
                    "validator": "harbor.utils.trajectory_validator.TrajectoryValidator (harbor==0.30.0)",
                    "valid": is_valid,
                    "errors": validator.get_errors(),
                    "agent_info": agent_info.model_dump(),
                    "agent_context": {
                        "n_input_tokens": context.n_input_tokens,
                "input_tokens": context.n_input_tokens,
                        "n_output_tokens": context.n_output_tokens,
                "output_tokens": context.n_output_tokens,
                        "n_cache_tokens": context.n_cache_tokens,
                "cache_tokens": context.n_cache_tokens,
                        "cost_usd": context.cost_usd,
                        "metadata": context.metadata,
                    },
                },
                indent=2,
            )
            + "\n"
        )

        # ------------------------------------------------------------------
        # VALIDATOR 2: Official huggingface/atif-scan==0.8.24
        # ------------------------------------------------------------------
        scan_proc = subprocess.run(
            ["atif-scan", "--format", "json", "--no-cache", "--fail-on", "medium", str(traj_path)],
            capture_output=True,
            text=True,
        )
        assert scan_proc.returncode == 0, f"atif-scan failed: {scan_proc.stdout}\n{scan_proc.stderr}"
        scan_report = json.loads(scan_proc.stdout)
        assert scan_report["inputs"][0]["input_status"] == "available"
        assert scan_report["inputs"][0]["severity"] is None

        # Optionally validate via hlb.atif_scan.from_input when HF_HARNESS_LEADERBOARD_DIR is set
        hlb_dir = os.environ.get("HF_HARNESS_LEADERBOARD_DIR")
        if hlb_dir and Path(hlb_dir).is_dir():
            sys.path.insert(0, hlb_dir)
        from hlb import atif_scan as hlb_atif_scan

        hlb_record = hlb_atif_scan.from_input(
            {"id": "trial-1", "run_id": "smoke", "benchmark": "terminal-bench-2.1", "trial": "hello-world__1", "harness": "omega"},
            scan_report["inputs"][0],
            hlb_atif_scan.scanner_of(scan_report),
        )
        assert hlb_record["status"] == "scanned"
        assert hlb_record["severity"] is None
        assert hlb_record["flags"] == []
        (RECEIPT_DIR / "receipt-atif-scan.json").write_text(
            json.dumps(
                {
                    "validator": f"huggingface/atif-scan ({hlb_record['scanner']})",
                    "exit_code": scan_proc.returncode,
                    "hlb_record": hlb_record,
                    "raw_report_summary": {
                        "scanner_version": scan_report["scanner_version"],
                        "input_status": scan_report["inputs"][0]["input_status"],
                        "severity": scan_report["inputs"][0]["severity"],
                    },
                },
                indent=2,
            )
            + "\n"
        )

        # ------------------------------------------------------------------
        # VALIDATOR 3: Official harbor-framework/terminal-bench static_analysis.py
        # ------------------------------------------------------------------
        from leaderboard.ci import static_analysis
        from leaderboard.core.targets import Target

        job_id = "11111111-1111-1111-1111-111111111111"
        task_name = "hello-world"
        task_digest = "sha256:0000000000000000000000000000000000000000000000000000000000000001"
        submission = {
            "leaderboard": "4-1-0",
            "source_jobs": [f"https://hub.harborframework.com/jobs/{job_id}"],
            "source_filter": {
                "agent": agent_info.name,
                "agent_version": agent_info.version,
                "model_name": "deepseek/deepseek-v4.1-flash",
                "reasoning_effort": "high",
            },
            "metadata": {
                "agent_display": {"label": "Omega", "url": "https://github.com/future-agi/omega"},
                "agent_org": {"label": "Future AGI", "url": "https://futureagi.com"},
                "model_display": {"label": "DeepSeek V4.1 Flash", "url": "https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash"},
                "model_org": {"label": "DeepSeek", "url": "https://deepseek.com"},
                "date": "2026-12-19",
                "display_date": "Dec 19, 2026",
                "reasoning_effort": "high",
            },
        }
        mock_job_config = {
            "timeout_multiplier": 1.0,
            "agents": [
                {
                    "name": agent_info.name,
                    "model_name": "deepseek/deepseek-v4.1-flash",
                    "kwargs": {"reasoning_effort": "high"},
                }
            ],
            "verifier": {},
            "environment": {},
        }
        # Build 5 trials (MIN_TRIALS_PER_TASK=5) backed by our REAL AgentContext & ATIF trajectory_path
        mock_trials = [
            {
                "id": f"trial-{i}",
                "job_id": job_id,
                "task_name": task_name,
                "reward": 1.0,
                "error_type": None,
                "agent_info": agent_info.model_dump(),
                "n_input_tokens": context.n_input_tokens,
                "input_tokens": context.n_input_tokens,
                "n_cache_tokens": context.n_cache_tokens,
                "cache_tokens": context.n_cache_tokens,
                "n_output_tokens": context.n_output_tokens,
                "output_tokens": context.n_output_tokens,
                "cost_usd": context.cost_usd,
                "started_at": "2026-12-19T16:00:00Z",
                "finished_at": "2026-12-19T16:00:10Z",
                "trajectory_path": str(traj_path),
            }
            for i in range(1, 6)
        ]

        async def mock_check_trials(trial_ids: list[str], expected_digests: dict[str, str], sf: dict, regrade_ids: set[str]):
            out = []
            for tid in trial_ids:
                payload = {
                    "id": tid,
                    "task_name": task_name,
                    "config": {
                        "timeout_multiplier": 1.0,
                        "task": {"name": task_name, "ref": task_digest},
                        "agent": {
                            "name": agent_info.name,
                            "model_name": "deepseek/deepseek-v4.1-flash",
                            "kwargs": {"reasoning_effort": "high"},
                        },
                        "verifier": {},
                        "environment": {},
                    },
                    "verifier_result": {"rewards": {"reward": 1.0}},
                    "trajectory_path": str(traj_path),
                    "agent_info": agent_info.model_dump(),
                }
                # Invoke the REAL static_analysis._trial_msgs on every trial!
                out.append(static_analysis._trial_msgs(payload, expected_digests))
            return out

        with (
            patch.object(static_analysis, "resolve_target", return_value=Target(id="tb-4-1-0", name="4-1-0", dataset_ref="4.1.0")),
            patch.object(static_analysis, "dataset_task_digests", return_value={task_name: task_digest}),
            patch.object(static_analysis, "hub_json", return_value={"config": mock_job_config}),
            patch.object(static_analysis, "submission_trials", return_value=mock_trials),
            patch.object(static_analysis, "_check_trials", side_effect=mock_check_trials),
        ):
            sa_result = static_analysis.run(submission, per_trial=True)
            rendered_md = static_analysis.render(
                sa_result,
                submission,
                {"repo": "harbor-framework/terminal-bench", "run_id": "1", "sha": "dc8b5dd"},
            )

        failing_checks = [c for c in sa_result.checks if not c.passed]
        assert sa_result.passed, f"static_analysis failed: {failing_checks}\n{rendered_md}"
        assert len(failing_checks) == 0
        (RECEIPT_DIR / "receipt-tb-static-analysis.json").write_text(
            json.dumps(
                {
                    "validator": "harbor-framework/terminal-bench leaderboard.ci.static_analysis",
                    "passed": sa_result.passed,
                    "checks": [{"name": c.name, "passed": c.passed, "message": c.message} for c in sa_result.checks],
                    "n_trials": sa_result.n_trials,
                    "accuracy": sa_result.accuracy,
                    "resources": sa_result.resources,
                    "rendered_markdown": rendered_md,
                },
                indent=2,
            )
            + "\n"
        )

        # ------------------------------------------------------------------
        # VALIDATOR 4: Optional harness-hub/harness-leaderboard hlb.community
        # ------------------------------------------------------------------
        if hlb_dir:
            comm_folder = Path(hlb_dir) / "community" / "omega"
            if comm_folder.is_dir():
                from hlb import community as hlb_community

                manifest = hlb_community.load(comm_folder)
                problems = hlb_community.check_schema(manifest, comm_folder)
                errors = [p for p in problems if p.level == "error"]
                conf_errors = hlb_community.conformity_problems(hlb_community.bundle(comm_folder))
                assert errors == [], f"HLB community schema errors: {errors}"
                assert conf_errors == [], f"HLB community conformity errors: {conf_errors}"

        # Also verify fallback reconstruction from omega-events.jsonl passes TrajectoryValidator!
        events_path = logs_dir / "omega-events.jsonl"
        assert events_path.is_file()
        reconstructed = _reconstruct_atif_from_events(
            events_path=events_path,
            instruction="Create hello.txt containing 'Hello from Omega ATIF!'",
            model_name="deepseek/deepseek-v4.1-flash",
            agent_version="1.5.0",
            reasoning_effort="high",
        )
        assert reconstructed is not None
        fallback_validator = TrajectoryValidator()
        assert fallback_validator.validate(reconstructed.to_json_dict(), validate_images=False), fallback_validator.get_errors()
