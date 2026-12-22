"""Offline adapter contracts; requires Harbor 0.24.0, never starts a container."""
import hashlib
import importlib.util
import os
import json
import shlex
import sys
import tempfile
import traceback
import unittest
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from harbor.models.agent.context import AgentContext

class OmegaAgentTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        # Load per test so the tests-only revision reports each missing contract.
        spec = importlib.util.spec_from_file_location("omega_agent", Path(__file__).with_name("omega_agent.py"))
        self.module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.module)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.deploy = self.root / "deploy with spaces"
        (self.deploy / "dist").mkdir(parents=True)
        (self.deploy / "dist/index.js").write_text("// built harness\n")
        self.mcp = ModuleType("omega_mcp")
        self.mcp.harbor_mcp_to_omega = Mock(return_value=None)
        self.modules = patch.dict(sys.modules, {"omega_mcp": self.mcp})
        self.modules.start()
        self.addCleanup(self.modules.stop)

    def agent(self, **kwargs):
        return self.module.OmegaAgent(logs_dir=self.root / "logs", omega_dir=str(self.deploy),
                          model_name="openai/example/model", **kwargs)

    def test_profile_defaults_and_validation(self):
        self.assertEqual(self.agent().profile, "full")
        for profile in ("long-horizon-v1", "long-horizon-v2"):
            with self.subTest(profile=profile):
                self.assertEqual(self.agent(profile=profile).profile, profile)
        for profile in ("", "unknown", "full~no-foraging", "full; echo nope"):
            with self.subTest(profile=profile), self.assertRaises(ValueError):
                self.agent(profile=profile)

    def test_effort_defaults_and_validation_before_base_initialization(self):
        self.assertIsNone(self.agent().effort)
        self.assertIsNone(self.agent(effort=None).effort)
        for effort in ("low", "medium", "high", "xhigh", "max"):
            with self.subTest(effort=effort):
                self.assertEqual(self.agent(effort=effort).effort, effort)
        for effort in ("", "auto", "HIGH", "high; echo nope", 1, False):
            with self.subTest(effort=effort), \
                 patch.object(self.module.BaseInstalledAgent, "__init__", return_value=None) as base:
                with self.assertRaisesRegex(ValueError, "effort"):
                    self.agent(effort=effort)
                base.assert_not_called()

    async def test_run_passes_effort_only_when_set(self):
        for effort in (None, "low", "medium", "high", "xhigh", "max"):
            with self.subTest(effort=effort):
                agent = self.agent(effort=effort)
                environment = SimpleNamespace(upload_file=AsyncMock())
                with patch.object(agent, "exec_as_root", new=AsyncMock()), \
                     patch.object(agent, "exec_as_agent", new=AsyncMock()) as execute:
                    await agent.run("task", environment, AgentContext())
                words = shlex.split(execute.await_args.kwargs["command"])
                if effort is None:
                    self.assertNotIn("--effort", words)
                else:
                    self.assertEqual(words[words.index("--effort") + 1], effort)

    def test_write_guard_defaults_and_validation_before_base_initialization(self):
        self.assertIsNone(self.agent().write_guard)
        self.assertIsNone(self.agent(write_guard=None).write_guard)
        for value in ("on", "off"):
            with self.subTest(write_guard=value):
                self.assertEqual(self.agent(write_guard=value).write_guard, value)
        for value, expected in ((True, "on"), (False, "off")):
            with self.subTest(write_guard=value):
                self.assertEqual(self.agent(write_guard=value).write_guard, expected)
        for value in ("", "ON", "true", "on; echo nope", 1, 0):
            with self.subTest(write_guard=value), \
                 patch.object(self.module.BaseInstalledAgent, "__init__", return_value=None) as base:
                with self.assertRaisesRegex(ValueError, "write_guard"):
                    self.agent(write_guard=value)
                base.assert_not_called()

    async def test_run_passes_the_write_guard_flag_only_when_set(self):
        for value, flags in ((None, []), ("on", ["--write-guard"]), ("off", ["--no-write-guard"])):
            with self.subTest(write_guard=value):
                agent = self.agent(write_guard=value)
                environment = SimpleNamespace(upload_file=AsyncMock())
                with patch.object(agent, "exec_as_root", new=AsyncMock()), \
                     patch.object(agent, "exec_as_agent", new=AsyncMock()) as execute:
                    await agent.run("task", environment, AgentContext())
                words = shlex.split(execute.await_args.kwargs["command"])
                self.assertEqual([word for word in words if word in ("--write-guard", "--no-write-guard")], flags)

    def write_result(self, agent, result):
        agent.logs_dir.mkdir(parents=True, exist_ok=True)
        (agent.logs_dir / "omega-result.json").write_text(json.dumps(result), encoding="utf-8")

    def test_usage_populates_harbor_context_from_synced_result(self):
        agent = self.agent()
        self.write_result(agent, {"usage": {"inputTokens": 13, "outputTokens": 7,
                                           "totalTokens": 20, "costUsd": 0.25}})
        context = AgentContext()
        agent.populate_context_post_run(context)
        self.assertEqual(context.n_input_tokens, 13)
        self.assertEqual(context.n_output_tokens, 7)
        self.assertEqual(context.cost_usd, 0.25)
        self.assertIsNone(context.n_cache_tokens)
        self.assertIsNone(context.model_usage)

    def test_token_lower_bound_is_metadata_only(self):
        agent = self.agent()
        self.write_result(agent, {"usage": {"inputTokens": 13, "outputTokens": 7, "costUsd": 0.25,
                                           "tokensLowerBound": True, "callsWithUnknownTokens": 2}})
        context = AgentContext(metadata={"other": "keep"})
        agent.populate_context_post_run(context)
        self.assertIsNone(context.n_input_tokens)
        self.assertIsNone(context.n_output_tokens)
        self.assertEqual(context.cost_usd, 0.25)
        self.assertEqual(context.metadata, {"other": "keep", "omega": {"usage": {
            "inputTokens": 13, "outputTokens": 7, "tokensLowerBound": True, "callsWithUnknownTokens": 2,
        }}})

    def test_cost_lower_bound_is_metadata_only(self):
        agent = self.agent()
        self.write_result(agent, {"usage": {"inputTokens": 0, "outputTokens": 7,
                                           "costUsd": 0, "costUsdLowerBound": True}})
        context = AgentContext()
        agent.populate_context_post_run(context)
        self.assertEqual(context.n_input_tokens, 0)
        self.assertEqual(context.n_output_tokens, 7)
        self.assertIsNone(context.cost_usd)
        self.assertEqual(context.metadata, {"omega": {"usage": {"costUsd": 0, "costUsdLowerBound": True}}})

    def test_pristine_refusal_is_metadata_even_without_usage(self):
        agent = self.agent()
        self.write_result(agent, {"attempts": {"pristineChanged": True, "unexpected": "exclude"}})
        context = AgentContext()
        agent.populate_context_post_run(context)
        self.assertEqual(context.metadata, {"omega": {"attempts": {"pristineChanged": True}}})

    def test_omega_metadata_merges_into_existing_sections(self):
        agent = self.agent()
        self.write_result(agent, {
            "usage": {"inputTokens": 13, "tokensLowerBound": True, "unknownUsage": "exclude"},
            "attempts": {"pristineChanged": True, "unknownAttempt": "exclude"},
        })
        context = AgentContext(metadata={"other": "keep", "omega": {
            "otherOmega": "keep",
            "usage": {"inputTokens": 0, "otherUsage": "keep"},
            "attempts": {"pristineChanged": False, "otherAttempt": "keep"},
        }})
        agent.populate_context_post_run(context)
        self.assertEqual(context.metadata, {"other": "keep", "omega": {
            "otherOmega": "keep",
            "usage": {"inputTokens": 13, "tokensLowerBound": True, "otherUsage": "keep"},
            "attempts": {"pristineChanged": True, "otherAttempt": "keep"},
        }})

    def test_omega_metadata_replaces_only_sections_it_emits(self):
        agent = self.agent()
        self.write_result(agent, {"attempts": {"pristineChanged": True}})
        for existing, expected in (
            ("invalid namespace", {"attempts": {"pristineChanged": True}}),
            ({"usage": "opaque", "attempts": "invalid section"},
             {"usage": "opaque", "attempts": {"pristineChanged": True}}),
        ):
            with self.subTest(existing=existing):
                context = AgentContext(metadata={"omega": existing})
                agent.populate_context_post_run(context)
                self.assertEqual(context.metadata, {"omega": expected})

    def test_usage_missing_fields_stay_unset(self):
        agent = self.agent()
        self.write_result(agent, {"usage": {"inputTokens": 13, "costUsd": None}})
        context = AgentContext()
        agent.populate_context_post_run(context)
        self.assertEqual(context.n_input_tokens, 13)
        self.assertIsNone(context.n_output_tokens)
        self.assertIsNone(context.cost_usd)
        self.assertIsNone(context.n_cache_tokens)

    def test_usage_preserves_reported_zero_values(self):
        agent = self.agent()
        self.write_result(agent, {"usage": {"inputTokens": 0, "outputTokens": 0, "costUsd": 0}})
        context = AgentContext()
        agent.populate_context_post_run(context)
        self.assertEqual(context.n_input_tokens, 0)
        self.assertEqual(context.n_output_tokens, 0)
        self.assertEqual(context.cost_usd, 0)

    def test_usage_absent_or_unreadable_result_leaves_context_unchanged(self):
        agent = self.agent()
        context = AgentContext()
        agent.populate_context_post_run(context)
        self.assertTrue(context.is_empty())
        for result in ({}, {"usage": None}, {"usage": {}}, {"usage": []}, None):
            with self.subTest(result=result):
                self.write_result(agent, result)
                agent.populate_context_post_run(context)
                self.assertTrue(context.is_empty())
        (agent.logs_dir / "omega-result.json").write_text("{partial", encoding="utf-8")
        agent.populate_context_post_run(context)
        self.assertTrue(context.is_empty())
        context.n_input_tokens = 8
        self.write_result(agent, {"usage": {"inputTokens": None}})
        agent.populate_context_post_run(context)
        self.assertEqual(context.n_input_tokens, 8)

    def test_declares_mcp_and_skills_capabilities(self):
        self.assertTrue(self.module.OmegaAgent.capabilities.mcp_servers)
        self.assertTrue(self.module.OmegaAgent.capabilities.skills)

    async def test_run_passes_skills_dir_only_when_set(self):
        for skills_dir in (None, "", "/skills", "/runtime/skills with spaces"):
            with self.subTest(skills_dir=skills_dir):
                agent = self.agent(skills_dir=skills_dir)
                environment = SimpleNamespace(upload_file=AsyncMock())
                with patch.object(agent, "exec_as_root", new=AsyncMock()), \
                     patch.object(agent, "exec_as_agent", new=AsyncMock()) as execute:
                    await agent.run("task", environment, AgentContext())
                words = shlex.split(execute.await_args.kwargs["command"])
                if not skills_dir:
                    self.assertNotIn("--skills-dir", words)
                else:
                    self.assertEqual(words.count("--skills-dir"), 1)
                    self.assertEqual(words[words.index("--skills-dir") + 1], skills_dir)

    async def test_run_sets_default_node_heap_limit_without_overriding_existing_node_options(self):
        import subprocess
        agent = self.agent()
        environment = SimpleNamespace(upload_file=AsyncMock())
        with patch.object(agent, "exec_as_root", new=AsyncMock()), \
             patch.object(agent, "exec_as_agent", new=AsyncMock()) as execute:
            await agent.run("task", environment, AgentContext())
        command = execute.await_args.kwargs["command"]
        self.assertIn('NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=1536}"', command)
        unset_out = subprocess.check_output(
            ["sh", "-c", 'NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=1536}" sh -c \'printf "%s" "$NODE_OPTIONS"\''],
            env={"PATH": os.environ.get("PATH", "")}, text=True,
        )
        self.assertEqual(unset_out, "--max-old-space-size=1536")
        preset_out = subprocess.check_output(
            ["sh", "-c", 'NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=1536}" sh -c \'printf "%s" "$NODE_OPTIONS"\''],
            env={"PATH": os.environ.get("PATH", ""), "NODE_OPTIONS": "--max-old-space-size=3072"}, text=True,
        )
        self.assertEqual(preset_out, "--max-old-space-size=3072")

    def test_accepts_google_and_gemini_model_prefixes(self):
        for model_name in ("google/gemini-2.5-pro", "gemini/gemini-2.5-flash"):
            with self.subTest(model_name=model_name):
                agent = self.module.OmegaAgent(
                    logs_dir=self.root / "logs", omega_dir=str(self.deploy), model_name=model_name,
                    critic="on", critic_model=model_name, deadline_sec=400,
                )
                self.assertEqual(agent.model, model_name)
        for bad in ("google/", "gemini/", "unsupported/model"):
            with self.subTest(bad=bad):
                with self.assertRaisesRegex(ValueError, "model_name"):
                    self.module.OmegaAgent(logs_dir=self.root / "logs", omega_dir=str(self.deploy), model_name=bad)

    async def test_run_rejects_invalid_mcp_config_before_remote_changes(self):
        self.mcp.harbor_mcp_to_omega.side_effect = ValueError("private MCP configuration details")
        agent = self.agent(mcp_servers=[SimpleNamespace(name="fixture")])
        environment = SimpleNamespace(upload_file=AsyncMock())
        context = AgentContext()
        with patch.object(agent, "exec_as_root", new=AsyncMock()) as root, \
             patch.object(agent, "exec_as_agent", new=AsyncMock()) as execute:
            with self.assertRaisesRegex(ValueError, "^Invalid MCP server configuration$") as raised:
                await agent.run("task", environment, context)
        self.mcp.harbor_mcp_to_omega.assert_called_once_with(agent.mcp_servers)
        environment.upload_file.assert_not_called()
        root.assert_not_called()
        execute.assert_not_called()
        self.assertTrue(context.is_empty())
        self.assertNotIn("private MCP configuration details", "".join(traceback.format_exception(raised.exception)))

    async def test_run_uploads_mcp_list_next_to_instruction_and_passes_config(self):
        for servers in ([], [{"name": "fixture", "command": "fixture-server", "args": ["with spaces"]}]):
            with self.subTest(servers=servers):
                self.mcp.harbor_mcp_to_omega.reset_mock()
                self.mcp.harbor_mcp_to_omega.return_value = servers
                agent = self.agent(mcp_servers=[SimpleNamespace(name="fixture")])
                uploaded = {}

                async def upload(local, remote):
                    uploaded[remote] = Path(local).read_text(encoding="utf-8")

                environment = SimpleNamespace(upload_file=AsyncMock(side_effect=upload))
                with patch.object(agent, "exec_as_root", new=AsyncMock()) as root, \
                     patch.object(agent, "exec_as_agent", new=AsyncMock()) as execute:
                    await agent.run("task", environment, AgentContext())
                self.mcp.harbor_mcp_to_omega.assert_called_once_with(agent.mcp_servers)
                words = shlex.split(execute.await_args.kwargs["command"])
                config = words[words.index("--mcp-config") + 1]
                self.assertEqual(Path(config).parent, Path("/installed-agent/omega"))
                self.assertEqual(json.loads(uploaded[config]), servers)
                self.assertEqual(uploaded["/installed-agent/omega/instruction.txt"], "task")
                self.assertEqual(len(uploaded), 2)
                self.assertTrue(any(config in call.kwargs["command"] and "chmod" in call.kwargs["command"]
                                    for call in root.await_args_list))

    async def test_run_omits_mcp_config_when_helper_returns_none_or_is_missing(self):
        for helper in (self.mcp, None):
            with self.subTest(helper_available=helper is not None), \
                 patch.dict(sys.modules, {"omega_mcp": helper}):
                agent = self.agent()
                environment = SimpleNamespace(upload_file=AsyncMock())
                with patch.object(agent, "exec_as_root", new=AsyncMock()), \
                     patch.object(agent, "exec_as_agent", new=AsyncMock()) as execute:
                    await agent.run("task", environment, AgentContext())
                self.assertNotIn("--mcp-config", shlex.split(execute.await_args.kwargs["command"]))
                environment.upload_file.assert_awaited_once()

    async def test_install_uploads_deploy_and_entry_and_installs_node_22(self):
        agent = self.agent()
        environment = SimpleNamespace(default_user="agent user", upload_dir=AsyncMock(), upload_file=AsyncMock())
        with patch.object(agent, "ensure_system_dependencies", new=AsyncMock()) as deps, \
             patch.object(agent, "exec_as_agent", new=AsyncMock()) as execute, \
             patch.object(agent, "exec_as_root", new=AsyncMock()) as root:
            await agent.install(environment)
        deps.assert_awaited_once_with(environment, ("curl",))
        install = execute.await_args.kwargs["command"]
        self.assertIn("nvm install 22", install)
        self.assertTrue(install.startswith("set -euo pipefail; "))
        environment.upload_dir.assert_awaited_once_with(str(self.deploy), "/installed-agent/omega")
        environment.upload_file.assert_any_await(Path(__file__).with_name("omega-entry.mjs"),
                                                 "/installed-agent/omega/omega-entry.mjs")
        commands = "\n".join(call.kwargs["command"] for call in root.await_args_list)
        self.assertIn("test -f /installed-agent/omega/dist/index.js", commands)
        self.assertIn("chmod -R a+rX", commands)
        self.assertIn("chown -R 'agent user'", commands)

    async def test_install_rejects_unbuilt_deploy_before_remote_changes(self):
        (self.deploy / "dist/index.js").unlink()
        agent = self.agent()
        with patch.object(agent, "exec_as_agent", new=AsyncMock()) as execute:
            with self.assertRaises(ValueError):
                await agent.install(SimpleNamespace())
        execute.assert_not_awaited()

    async def test_run_uploads_instruction_and_quotes_model_profile_and_logs(self):
        agent = self.agent(profile="long-horizon-v1")
        instruction = "Unicode instruction: café\nDo not put this text in argv."
        uploaded = []

        async def upload(local, remote):
            uploaded.append((Path(local).read_text(encoding="utf-8"), remote))

        environment = SimpleNamespace(default_user=None, upload_file=AsyncMock(side_effect=upload))
        with patch.object(agent, "exec_as_agent", new=AsyncMock()) as execute, \
             patch.object(agent, "exec_as_root", new=AsyncMock()):
            await agent.run(instruction, environment, SimpleNamespace())
        self.assertEqual(uploaded, [(instruction, "/installed-agent/omega/instruction.txt")])
        command = execute.await_args.kwargs["command"]
        self.assertNotIn(instruction, command)
        self.assertIn('--workdir "$PWD"', command)
        self.assertIn(". ~/.nvm/nvm.sh", command)
        words = shlex.split(command)
        self.assertEqual(words[words.index("--profile") + 1], "long-horizon-v1")
        self.assertEqual(words[words.index("--model") + 1], "openai/example/model")
        self.assertEqual(words[words.index("--result") + 1], str(agent.environment_logs_dir / "omega-result.json"))

    async def test_run_passes_long_horizon_v2_profile(self):
        agent = self.agent(profile="long-horizon-v2")
        environment = SimpleNamespace(upload_file=AsyncMock())
        with patch.object(agent, "exec_as_root", new=AsyncMock()), \
             patch.object(agent, "exec_as_agent", new=AsyncMock()) as execute:
            await agent.run("task", environment, AgentContext())
        words = shlex.split(execute.await_args.kwargs["command"])
        self.assertEqual(words[words.index("--profile") + 1], "long-horizon-v2")

    async def test_run_propagates_agent_failure(self):
        agent = self.agent()
        environment = SimpleNamespace(default_user=None, upload_file=AsyncMock())
        with patch.object(agent, "exec_as_root", new=AsyncMock()), \
             patch.object(agent, "exec_as_agent", new=AsyncMock(side_effect=RuntimeError("failed"))):
            with self.assertRaisesRegex(RuntimeError, "failed"):
                await agent.run("task", environment, SimpleNamespace())


    # Team (society) kwargs: society_integrator, society_parts_file, society_parts_sha256, society_width and society_seats.
    # Made-up parts only.
    PARTS = {"parts": [{"goal": "Write notes/alpha.txt with the alpha notes"},
                       {"goal": "Write notes/beta.txt with the beta notes", "owner": "harness:member-02"},
                       {"goal": "Write notes/gamma.txt with the gamma notes"}]}

    def parts_file(self, value=None, name="parts with spaces.json"):
        path = self.root / name
        if isinstance(value, bytes):
            path.write_bytes(value)
        else:
            path.write_text(value if isinstance(value, str) else json.dumps(self.PARTS if value is None else value),
                            encoding="utf-8")
        return path, hashlib.sha256(path.read_bytes()).hexdigest()

    def assert_refused_before_base_init(self, pattern, **kwargs):
        with patch.object(self.module.BaseInstalledAgent, "__init__", return_value=None) as base:
            with self.assertRaisesRegex(ValueError, pattern):
                self.agent(**kwargs)
            base.assert_not_called()

    async def critic_argv(self, **kwargs):
        try:
            agent = self.agent(**kwargs)
        except ValueError as exc:
            self.fail(f"valid adapter configuration refused: {exc}")
        with patch.object(agent, "exec_as_root", new=AsyncMock()), \
             patch.object(agent, "exec_as_agent", new=AsyncMock()) as execute:
            await agent.run("fixture goal", SimpleNamespace(upload_file=AsyncMock()), AgentContext())
        return shlex.split(execute.await_args.kwargs["command"])

    async def test_critic_flags_in_entry_argv(self):
        options = dict(critic="on", critic_model="openai/fixture/reviewer", critic_effort="medium",
                       critic_budget_sec="40", critic_max_tokens=9000, deadline_sec=400, arm="S1")
        words = await self.critic_argv(**options)
        for name, value in options.items():
            flag = "--" + name.replace("_", "-")
            self.assertEqual(words.count(flag), 1, flag)
            self.assertEqual(words[words.index(flag) + 1], str(value))

    async def test_critic_default_model_and_effort_inherit_entry_defaults(self):
        words = await self.critic_argv(critic="on", deadline_sec=400, effort="high")
        self.assertIn("--critic", words)
        self.assertEqual(words[words.index("--critic") + 1], "on")
        # The entry may receive an explicit default or apply it locally.
        if "--critic-model" in words:
            self.assertEqual(words[words.index("--critic-model") + 1], "openai/example/model")
        if "--critic-effort" in words:
            self.assertEqual(words[words.index("--critic-effort") + 1], "low")

    async def test_critic_independent_of_skeptic_ablation(self):
        for profile in ("full~no-adversarialVerify", "long-horizon~no-adversarialVerify"):
            for critic in ("on", "off"):
                with self.subTest(profile=profile, critic=critic):
                    words = await self.critic_argv(profile=profile, critic=critic, deadline_sec=400)
                    self.assertIn("--profile", words)
                    self.assertEqual(words[words.index("--profile") + 1], profile)
                    effective = words[words.index("--critic") + 1] if "--critic" in words else "off"
                    self.assertEqual(effective, critic)

    def test_critic_kwarg_refusals_before_base_initialization(self):
        for name, bad_values in (("critic", (False, "ON", "yes")), ("critic_effort", (False, "HIGH", "")),
                                 ("critic_model", (42, "", "openai/", "anthropic/fixture")),
                                 ("critic_budget_sec", (True, 0, -1, "bad")),
                                 ("critic_max_tokens", (False, 0, -1, "1.5")),
                                 ("deadline_sec", (True, 0, -1, "bad"))):
            for value in bad_values:
                with self.subTest(name=name, value=value):
                    options = {"critic": "on", "deadline_sec": 400, name: value}
                    self.assert_refused_before_base_init("deadline" if name == "deadline_sec" else "critic", **options)

    def test_critic_needs_deadline_and_single_agent(self):
        self.assert_refused_before_base_init("deadline", critic="on")
        for team in ({}, {"arm": "T", "society_integrator": "rewrite"},
                     {"arm": "T-int", "society_integrator": "verifier-only"}):
            with self.subTest(team=team):
                self.assert_refused_before_base_init("critic", profile="society", critic="on", deadline_sec=400, **team)

    async def test_install_uploads_critic_next_to_entry(self):
        agent = self.agent()
        environment = SimpleNamespace(default_user=None, upload_dir=AsyncMock(), upload_file=AsyncMock())
        with patch.object(agent, "ensure_system_dependencies", new=AsyncMock()), \
             patch.object(agent, "exec_as_agent", new=AsyncMock()), patch.object(agent, "exec_as_root", new=AsyncMock()):
            await agent.install(environment)
        environment.upload_file.assert_any_await(Path(__file__).with_name("omega-critic.mjs"),
                                                 "/installed-agent/omega/omega-critic.mjs")

    def test_society_profile_is_accepted_and_team_kwargs_default_off(self):
        agent = self.agent(profile="society")
        self.assertEqual(agent.profile, "society")
        self.assertEqual(agent.society_args, [])
        self.assertIsNone(agent.society_parts)
        self.assertEqual(self.agent().society_args, [])

    def test_team_kwargs_need_the_society_profile(self):
        path, digest = self.parts_file()
        for kwargs in ({"society_integrator": "rewrite"}, {"society_width": 3}, {"society_seats": 3}, {"society_parts_file": str(path)},
                       {"society_parts_file": str(path), "society_parts_sha256": digest}):
            for profile in ("full", "long-horizon-v1", "long-horizon-v2"):
                with self.subTest(kwargs=kwargs, profile=profile):
                    self.assert_refused_before_base_init("profile=society", profile=profile, **kwargs)

    def test_society_integrator_validation(self):
        for mode in ("rewrite", "verifier-only"):
            with self.subTest(mode=mode):
                agent = self.agent(profile="society", society_integrator=mode)
                self.assertEqual(agent.society_args, ["--society-integrator", mode])
        for mode in ("", "Rewrite", "verifier", "rewrite; echo nope", 1, True):
            with self.subTest(mode=mode):
                self.assert_refused_before_base_init("society_integrator", profile="society", society_integrator=mode)

    def test_society_width_validation(self):
        for width, word in ((1, "1"), ("3", "3"), (32, "32"), ("32", "32")):
            with self.subTest(width=width):
                agent = self.agent(profile="society", society_width=width)
                self.assertEqual(agent.society_args, ["--society-width", word])
        for width in (0, 33, "0", "33", -1, "3.5", 3.0, "x", "", "३", True, False, [3]):
            with self.subTest(width=width):
                self.assert_refused_before_base_init("society_width", profile="society", society_width=width)

    def test_society_seats_validation(self):
        for seats, word in ((1, "1"), ("3", "3"), (20, "20"), ("20", "20")):
            with self.subTest(seats=seats):
                agent = self.agent(profile="society", society_seats=seats)
                self.assertEqual(agent.society_args, ["--society-seats", word])
        for seats in (0, 21, "0", "21", -1, "2.5", 3.0, "x", "", True, False, [3]):
            with self.subTest(seats=seats):
                self.assert_refused_before_base_init("society_seats", profile="society", society_seats=seats)

    def test_society_parts_file_is_read_hashed_and_passed_with_its_hash(self):
        path, digest = self.parts_file()
        agent = self.agent(profile="society", society_parts_file=str(path))
        self.assertEqual(agent.society_parts, path.read_bytes())
        self.assertEqual(agent.society_args, ["--society-parts-file", "/installed-agent/omega/society-parts.json",
                                              "--society-parts-sha256", digest])
        for expected in (digest, digest.upper()):
            with self.subTest(expected=expected):
                agent = self.agent(profile="society", society_parts_file=path, society_parts_sha256=expected,
                                   society_integrator="verifier-only", society_width="3", society_seats=3)
                self.assertEqual(agent.society_args, ["--society-integrator", "verifier-only", "--society-width", "3",
                                                      "--society-seats", "3",
                                                      "--society-parts-file", "/installed-agent/omega/society-parts.json",
                                                      "--society-parts-sha256", digest])

    def test_society_parts_file_refusals_before_base_initialization(self):
        too_many = {"parts": [{"goal": f"Write section {index + 1} of the handbook"} for index in range(21)]}
        for label, value in (
                ("not JSON", '{"parts": ['),
                ("not UTF-8", b"{\xff\xfe}"),
                ("a byte order mark", b"\xef\xbb\xbf" + json.dumps(self.PARTS).encode("utf-8")),
                ("larger than 1 MiB", json.dumps(self.PARTS) + " " * (1024 * 1024)),
                ("a goal blank by the entry's rules", {"parts": [{"goal": "\ufeff "}]}),
                ("a list", json.dumps(self.PARTS["parts"])),
                ("an extra key", {"parts": self.PARTS["parts"], "notes": "x"}),
                ("no parts", {"sha256": "a" * 64}),
                ("an empty list", {"parts": []}),
                ("parts not a list", {"parts": {"goal": "Write a.md"}}),
                ("21 parts", too_many),
                ("a part not an object", {"parts": ["Write a.md"]}),
                ("a part with an extra key", {"parts": [{"goal": "Write a.md", "depends": "part-2"}]}),
                ("a part with no goal", {"parts": [{"owner": "harness:member-01"}]}),
                ("a blank goal", {"parts": [{"goal": "  "}]}),
                ("a goal not text", {"parts": [{"goal": 7}]}),
                ("one goal twice", {"parts": [{"goal": "Write a.md"}, {"goal": "write A md!"}]}),
                ("an owner not text", {"parts": [{"goal": "Write a.md", "owner": 1}]}),
                ("a sha256 key", {"parts": self.PARTS["parts"], "sha256": "a" * 64})):
            with self.subTest(label=label):
                path, _ = self.parts_file(value)
                self.assert_refused_before_base_init("society_parts_file", profile="society", society_parts_file=str(path))
        self.assert_refused_before_base_init("society_parts_file", profile="society",
                                             society_parts_file=str(self.root / "missing.json"))
        self.assert_refused_before_base_init("society_parts_file", profile="society", society_parts_file=str(self.root))
        self.assert_refused_before_base_init("society_parts_file", profile="society", society_parts_file=7)
        if hasattr(os, "mkfifo"):
            pipe = self.root / "parts-pipe"
            os.mkfifo(pipe)
            self.assert_refused_before_base_init("regular file", profile="society", society_parts_file=str(pipe))

    def test_society_parts_sha256_refusals_before_base_initialization(self):
        path, digest = self.parts_file()
        other = hashlib.sha256(b"other bytes").hexdigest()
        self.assert_refused_before_base_init("does not match", profile="society", society_parts_file=str(path),
                                             society_parts_sha256=other)
        for bad in ("", "abc", digest[1:], digest + "0", "g" * 64, 7):
            with self.subTest(bad=bad):
                self.assert_refused_before_base_init("society_parts_sha256", profile="society",
                                                     society_parts_file=str(path), society_parts_sha256=bad)
        self.assert_refused_before_base_init("society_parts_sha256 needs society_parts_file", profile="society",
                                             society_parts_sha256=digest)

    async def test_run_uploads_the_parts_read_at_init_and_passes_the_team_flags(self):
        path, digest = self.parts_file()
        original = path.read_bytes()
        agent = self.agent(profile="society", society_parts_file=str(path), society_integrator="rewrite", society_width=3,
                           society_seats=3)
        path.write_text(json.dumps({"parts": [{"goal": "Write a changed note"}]}), encoding="utf-8")
        uploaded = {}

        async def upload(local, remote):
            uploaded[remote] = Path(local).read_bytes()

        environment = SimpleNamespace(upload_file=AsyncMock(side_effect=upload))
        with patch.object(agent, "exec_as_root", new=AsyncMock()) as root, \
             patch.object(agent, "exec_as_agent", new=AsyncMock()) as execute:
            await agent.run("task", environment, AgentContext())
        remote = "/installed-agent/omega/society-parts.json"
        self.assertEqual(uploaded[remote], original)
        self.assertEqual(len(uploaded), 2)
        words = shlex.split(execute.await_args.kwargs["command"])
        self.assertEqual(words[words.index("--profile") + 1], "society")
        self.assertEqual(words[words.index("--society-parts-file") + 1], remote)
        self.assertEqual(words[words.index("--society-parts-sha256") + 1], digest)
        self.assertEqual(words[words.index("--society-integrator") + 1], "rewrite")
        self.assertEqual(words[words.index("--society-width") + 1], "3")
        self.assertEqual(words[words.index("--society-seats") + 1], "3")
        self.assertNotIn("alpha", execute.await_args.kwargs["command"])
        self.assertTrue(any(remote in call.kwargs["command"] and "chmod" in call.kwargs["command"]
                            for call in root.await_args_list))

    async def test_run_passes_no_team_flag_without_team_kwargs(self):
        for profile in ("full", "society"):
            with self.subTest(profile=profile):
                agent = self.agent(profile=profile)
                environment = SimpleNamespace(upload_file=AsyncMock())
                with patch.object(agent, "exec_as_root", new=AsyncMock()), \
                     patch.object(agent, "exec_as_agent", new=AsyncMock()) as execute:
                    await agent.run("task", environment, AgentContext())
                command = execute.await_args.kwargs["command"]
                self.assertNotIn("--society-", command)
                environment.upload_file.assert_awaited_once()

    # D2 dispatch guard: every refusal raises before the base initializer and carries fixed text.
    def refuses(self, text, **kwargs):
        with patch.object(self.module.BaseInstalledAgent, "__init__", return_value=None) as base:
            with self.assertRaises(ValueError) as raised:
                self.agent(**kwargs)
        self.assertEqual(str(raised.exception), text)
        base.assert_not_called()

    def test_arm_sk_is_refused_before_base_initialization(self):
        self.refuses("arm SK is refused: use attempts separately from registered arms, with a valid count and budgets", arm="SK")

    def test_arm_bad_value_is_refused_before_base_initialization(self):
        for arm in ("", "s1", "T-INT", "K", "S1 ", "x; echo nope", 1, False, ["S1"]):
            with self.subTest(arm=arm):
                self.refuses("arm must be S1, T or T-int", arm=arm)

    def test_arm_s1_twin_assertion_refuses_team_kwarg_and_society_profile(self):
        text = "arm S1 takes no team kwarg and no society profile"
        self.refuses(text, arm="S1", profile="society")
        self.refuses(text, arm="S1", profile="society", society_integrator="rewrite")
        self.refuses(text, arm="S1", society_width=2)
        self.refuses(text, arm="S1", society_seats=2)
        self.refuses(text, arm="S1", society_integrator="verifier-only")

    def test_arm_t_twin_assertion_needs_society_profile_and_rewrite(self):
        text = "arm T needs profile=society and society_integrator=rewrite"
        self.refuses(text, arm="T")
        self.refuses(text, arm="T", profile="society")
        self.refuses(text, arm="T", profile="society", society_integrator="verifier-only")
        self.refuses(text, arm="T", profile="long-horizon-v2", society_integrator="rewrite")

    def test_arm_t_int_twin_assertion_needs_society_profile_and_verifier_only(self):
        text = "arm T-int needs profile=society and society_integrator=verifier-only"
        self.refuses(text, arm="T-int")
        self.refuses(text, arm="T-int", profile="society")
        self.refuses(text, arm="T-int", profile="society", society_integrator="rewrite")
        self.refuses(text, arm="T-int", profile="full", society_integrator="verifier-only")

    def test_invalid_attempt_configuration_is_refused_before_base_initialization(self):
        text = "attempts is refused: use attempts separately from registered arms, with a valid count and budgets"
        for value in (None, 0, 9, 3, "2", False):
            with self.subTest(value=value):
                self.refuses(text, attempts=value)
        valid = dict(swarm=True, attempts_budget_usd="1.25", attempts_budget_sec=20)
        for extra in (dict(arm="S1"), dict(profile="society"), dict(society_width=2), dict(mcp_servers=[object()]),
                      dict(attempts=9), dict(deadline_sec=65), dict(attempts_budget_usd="nan"), dict(swarm="x")):
            self.refuses(text, **(valid | extra))

    async def test_copies_refuse_mcp_helper_config_before_remote_changes(self):
        agent = self.agent(attempts=2, attempts_budget_usd=1, attempts_budget_sec=20)
        self.mcp.harbor_mcp_to_omega.return_value = [{"name": "fixture"}]
        environment = SimpleNamespace(upload_file=AsyncMock())
        with self.assertRaisesRegex(ValueError, "attempts is refused"):
            await agent.run("task", environment, AgentContext())
        environment.upload_file.assert_not_awaited()

    async def test_attempt_flags_reach_entry(self):
        for options, flags in [(dict(attempts="1"), ["--attempts", "1"]),
                (dict(attempts=2, attempts_budget_usd=1, attempts_budget_sec=20),
                 ["--attempts", "2", "--attempts-budget-usd", "1", "--attempts-budget-sec", "20"]),
                (dict(swarm="true", attempts_budget_usd="1.25", deadline_sec=120),
                 ["--deadline-sec", "120", "--swarm", "--attempts-budget-usd", "1.25"])]:
            agent = self.agent(**options)
            with patch.object(agent, "exec_as_root", new=AsyncMock()), \
                 patch.object(agent, "exec_as_agent", new=AsyncMock()) as execute:
                await agent.run("task", SimpleNamespace(upload_file=AsyncMock()), AgentContext())
            words = shlex.split(execute.await_args.kwargs["command"])
            first = words.index(flags[0])
            self.assertEqual(words[first:first + len(flags)], flags)
            self.assertNotIn("--arm", words)

    async def test_swarm_critic_forwards_explicit_mode_only(self):
        swarm = dict(swarm=True, attempts_budget_usd=2, attempts_budget_sec=180)
        for options in ({}, {"swarm_critic": "review"}, {"swarm_critic": "own-check"}):
            with self.subTest(options=options):
                words = await self.critic_argv(**swarm, **options)
                self.assertIn("--swarm", words)
                if not options:
                    self.assertNotIn("--swarm-critic", words)
                else:
                    self.assertEqual(words.count("--swarm-critic"), 1)
                    self.assertEqual(words[words.index("--swarm-critic") + 1], options["swarm_critic"])

    def test_swarm_critic_rejects_invalid_modes_before_base_initialization(self):
        for value in ("", "REVIEW", "on", "review ", False, 1):
            with self.subTest(value=value):
                self.assert_refused_before_base_init("swarm|attempts", swarm=True, swarm_critic=value,
                                                     attempts_budget_usd=2, attempts_budget_sec=180)

    def test_swarm_critic_requires_swarm_even_for_explicit_own_check(self):
        for mode in ("review", "own-check"):
            for options in ({}, {"attempts": 2, "attempts_budget_usd": 2, "attempts_budget_sec": 180}):
                with self.subTest(mode=mode, options=options):
                    self.assert_refused_before_base_init("swarm|attempts", swarm_critic=mode, **options)

    def test_unknown_kwarg_is_refused_without_key_or_value_in_text(self):
        with patch.object(self.module.BaseInstalledAgent, "__init__", return_value=None) as base:
            with self.assertRaises(ValueError) as raised:
                self.agent(synthetic_key_name="synthetic-value-123")
        self.assertEqual(str(raised.exception), "OmegaAgent got an agent kwarg it does not take")
        base.assert_not_called()
        trace = "".join(traceback.format_exception(raised.exception))
        self.assertNotIn("synthetic_key_name", trace)
        self.assertNotIn("synthetic-value-123", trace)

    def test_valid_arms_are_accepted(self):
        self.assertEqual(self.agent(arm="S1").arm, "S1")
        self.assertIsNone(self.agent().arm)
        team = dict(profile="society", society_width=2, society_seats=2)
        self.assertEqual(self.agent(arm="T", society_integrator="rewrite", **team).arm, "T")
        self.assertEqual(self.agent(arm="T-int", society_integrator="verifier-only", **team).arm, "T-int")

    def test_allowlist_accepts_every_harbor_0_24_0_kwarg(self):
        # Cited in omega_agent.py from site-packages/harbor: agents/base.py:138-150, agents/installed/base.py:594-602,
        # agents/factory.py:34 and :172/:196, trial/trial.py:1189-1199, cli/trials.py:681.
        import inspect
        import logging
        from harbor.agents.base import BaseAgent
        named = set()
        for cls in (BaseAgent, self.module.BaseInstalledAgent):
            named |= {n for n, p in inspect.signature(cls.__init__).parameters.items()
                      if p.kind in (p.POSITIONAL_OR_KEYWORD, p.KEYWORD_ONLY)} - {"self"}
        values = {"logger": logging.getLogger("synthetic"), "mcp_servers": [], "skills_dir": None,
                  "extra_env": {}, "load_trajectory": None, "environment_logs_dir": None,
                  "override_setup_timeout_sec": 10, "reasoning_effort": "high", "prompt_template_path": None,
                  "version": None, "config": None}
        # every named parameter of the two Harbor signatures is accepted (logs_dir and model_name are always given)
        self.assertLessEqual(named - {"logs_dir", "model_name"}, set(values))
        for name, value in values.items():
            with self.subTest(kwarg=name):
                self.assertIsNotNone(self.agent(**{name: value}))
        self.assertIsNotNone(self.agent(**values))

    async def test_run_passes_arm_word_to_entry_argv(self):
        cases = (("S1", {}), ("T", dict(profile="society", society_integrator="rewrite")),
                 ("T-int", dict(profile="society", society_integrator="verifier-only")))
        for arm, extra in cases:
            with self.subTest(arm=arm):
                agent = self.agent(arm=arm, **extra)
                environment = SimpleNamespace(upload_file=AsyncMock())
                with patch.object(agent, "exec_as_root", new=AsyncMock()), \
                     patch.object(agent, "exec_as_agent", new=AsyncMock()) as execute:
                    await agent.run("task", environment, AgentContext())
                words = shlex.split(execute.await_args.kwargs["command"])
                self.assertEqual(words[words.index("--arm") + 1], arm)
                self.assertEqual(words.count("--arm"), 1)

    async def test_run_omits_arm_flag_when_no_arm_is_given(self):
        agent = self.agent()
        with patch.object(agent, "exec_as_root", new=AsyncMock()), \
             patch.object(agent, "exec_as_agent", new=AsyncMock()) as execute:
            await agent.run("task", SimpleNamespace(upload_file=AsyncMock()), AgentContext())
        self.assertNotIn("--arm", shlex.split(execute.await_args.kwargs["command"]))


if __name__ == "__main__":
    unittest.main()
