"""Harbor 0.24 installed agent using a locally built Omega deploy folder."""
import hashlib
import json
import math
import os
import re
import stat
import shlex
import tempfile
from pathlib import Path
from harbor.agents.capabilities import AgentCapabilities
from harbor.agents.installed.base import BaseInstalledAgent
from harbor.agents.installed.node_install import nvm_node_install_snippet

REMOTE = "/installed-agent/omega"
ENTRY = REMOTE + "/omega-entry.mjs"
PARTS = REMOTE + "/society-parts.json"
SOCIETY_MAX_WIDTH = 32  # the entry's and the harness's cap on how many members work at the same time
SOCIETY_MAX_PARTS = 20  # the harness's cap on a team's given parts (core's default maxSubtaskRuns)
SOCIETY_MAX_SEATS = 20  # the harness's cap on a team's seats (HARNESS_SOCIETY_MAX_SEATS)
SOCIETY_PARTS_FILE_MAX_BYTES = 1024 * 1024
# The whitespace JavaScript's String.prototype.trim removes, so a goal is blank here exactly when the entry finds it blank.
JS_WHITESPACE = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a" \
                "\u2028\u2029\u202f\u205f\u3000\ufeff"
UNSET = object()
ATTEMPTS_REFUSAL = "attempts is refused: use attempts separately from registered arms, with a valid count and budgets"
ARMS = ("S1", "T", "T-int")
EFFORTS = ("low", "medium", "high", "xhigh", "max")
PROFILES = ("full", "long-horizon-v1", "long-horizon-v2", "society",
            "full~no-adversarialVerify", "long-horizon~no-adversarialVerify")
# Keyword names Harbor 0.24.0 passes to or accepts from an agent constructor, as read from site-packages/harbor:
#   agents/base.py:138-150 (BaseAgent.__init__): logs_dir, model_name, logger, mcp_servers, skills_dir, extra_env,
#     load_trajectory, environment_logs_dir; agents/base.py:162 pops override_setup_timeout_sec.
#   agents/installed/base.py:594-602 (BaseInstalledAgent.__init__): logs_dir, prompt_template_path, version, extra_env, config.
#   agents/factory.py:34 adds override_setup_timeout_sec; :172 and :196 pass logs_dir and model_name.
#   trial/trial.py:1196-1199 passes logs_dir and logger, and mcp_servers (:1189), skills_dir (:1191) and load_trajectory
#     (:1194) when set; trial/trial.py:1300-1304 passes environment_logs_dir (user agent only); agents/factory.py:245 and
#     :253 pass extra_env; cli/trials.py:681 puts reasoning_effort in the agent kwargs.
#   --agent-kwarg words reach the constructor through AgentConfig.kwargs (agents/factory.py:32).
HARBOR_KWARGS = frozenset({
    "logs_dir", "model_name", "logger", "mcp_servers", "skills_dir", "extra_env", "load_trajectory",
    "environment_logs_dir", "override_setup_timeout_sec", "prompt_template_path", "version", "config",
    "reasoning_effort"})


class OmegaAgent(BaseInstalledAgent):
    capabilities = AgentCapabilities(mcp_servers=True, skills=True)

    # Team kwargs, for profile="society" only (each maps to the entry flag of the same name): `society_integrator`
    # ("rewrite" or "verifier-only"), `society_width` (1 to 32 members at the same time) and `society_seats` (1 to 20 all-work
    # seats), both of which the entry defaults to the number of parts, `society_parts_file` (a JSON parts file on this host,
    # read once here, checked and uploaded as read) and `society_parts_sha256` (the file's expected sha256). The entry is
    # always given the hash of the bytes uploaded.
    def __init__(self, *args, omega_dir, profile="full", effort=None, society_integrator=None, society_parts_file=None,
                 society_parts_sha256=None, society_width=None, society_seats=None, arm=None, write_guard=None, attempts=UNSET, swarm=False, swarm_critic=UNSET,
                 attempts_budget_usd=None, attempts_budget_sec=None, deadline_sec=None, deadline_margin_sec=None, critic=None,
                 critic_model=None, critic_effort=None, critic_budget_sec=None, critic_max_tokens=None, **kwargs):
        # Dispatch guard: fixed text, no kwarg name or value, and nothing is initialized before it passes.
        if any(name not in HARBOR_KWARGS for name in kwargs):
            raise ValueError("OmegaAgent got an agent kwarg it does not take")
        self.attempt_args, self.private_copies = self._attempt_flags(
            attempts, swarm, swarm_critic, attempts_budget_usd, attempts_budget_sec, deadline_sec, deadline_margin_sec,
            arm, profile == "society" or any(v is not None for v in (society_integrator, society_parts_file,
                society_parts_sha256, society_width, society_seats)), bool(kwargs.get("mcp_servers")))
        self.model = kwargs.get("model_name") or ""
        self.critic_args = self._parse_critic(critic, critic_model, critic_effort, critic_budget_sec,
                                              critic_max_tokens, deadline_sec, self.model, arm, profile)
        if arm is not None:
            self._check_arm(arm, profile, society_integrator, society_parts_file, society_parts_sha256, society_width,
                            society_seats)
        if profile not in PROFILES:
            raise ValueError("profile must be one of " + ", ".join(PROFILES))
        if effort is not None and effort not in EFFORTS:
            raise ValueError("effort must be low, medium, high, xhigh or max")
        # A YAML job config loads an unquoted `on` / `off` as a boolean: True and False mean the same as "on" and "off".
        write_guard = ("on" if write_guard else "off") if isinstance(write_guard, bool) else write_guard
        if write_guard is not None and write_guard not in ("on", "off"):
            raise ValueError("write_guard must be on or off")
        self.arm = arm
        self.profile = profile
        self.write_guard = write_guard
        self.effort = effort
        self.society_args, self.society_parts = self._parse_society(
            profile, society_integrator, society_parts_file, society_parts_sha256, society_width, society_seats)
        self.omega_dir = Path(omega_dir).resolve()
        if not isinstance(self.model, str) or not self.model.startswith(("openai/", "anthropic/", "google/", "gemini/")) or not self.model.split("/", 1)[1]:
            raise ValueError("model_name must be openai/<model>, anthropic/<model>, google/<model> or gemini/<model>")
        super().__init__(*args, **kwargs)

    @staticmethod
    def _attempt_flags(attempts, swarm, swarm_critic, usd, seconds, deadline, margin, arm, team, mcp):
        # Validate before base initialization; values reach the shell only as quoted argv words.
        def whole(value, minimum):
            if not isinstance(value, (int, str)) or not re.fullmatch(r"[0-9]{1,13}", str(value)):
                return False
            return minimum <= int(value) <= (2**53 - 1) // 1000

        words = []
        if deadline is not None:
            if not whole(deadline, 1):
                raise ValueError("deadline_sec expects a positive whole number")
            deadline = int(deadline)
            words += ["--deadline-sec", str(deadline)]
        if margin is not None:
            if deadline is None or not whole(margin, 0):
                raise ValueError("deadline_margin_sec needs deadline_sec and a nonnegative whole number")
            words += ["--deadline-margin-sec", str(int(margin))]
        if type(swarm) is not bool and not (isinstance(swarm, str) and swarm in ("true", "false")):
            raise ValueError(ATTEMPTS_REFUSAL)
        swarm = swarm is True or swarm == "true"
        if swarm_critic is not UNSET and (not swarm or not isinstance(swarm_critic, str)
                                          or swarm_critic not in ("review", "own-check")):
            raise ValueError("swarm_critic requires swarm and must be review or own-check")
        if not swarm and attempts is UNSET and seconds is None and usd is None:
            return words, False
        if team or arm is not None:
            raise ValueError(ATTEMPTS_REFUSAL)
        if attempts is UNSET:
            if not swarm:
                raise ValueError(ATTEMPTS_REFUSAL)
            k = 4
        else:
            if not whole(attempts, 1) or int(attempts) > 8:
                raise ValueError(ATTEMPTS_REFUSAL)
            k = int(attempts)
            words += ["--attempts", str(k)]
        if swarm:
            words.append("--swarm")
            if swarm_critic is not UNSET:
                words += ["--swarm-critic", swarm_critic]
        if (k > 1 or swarm) and (mcp or usd is None or seconds is None and deadline is None):
            raise ValueError(ATTEMPTS_REFUSAL)
        if usd is not None:
            if not isinstance(usd, (int, float, str)) or not re.fullmatch(r"(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)", str(usd)) \
                    or not math.isfinite(float(usd)) or float(usd) <= 0:
                raise ValueError(ATTEMPTS_REFUSAL)
            words += ["--attempts-budget-usd", str(usd)]
        if seconds is not None:
            if usd is None or not whole(seconds, 1):
                raise ValueError(ATTEMPTS_REFUSAL)
            if deadline is not None:
                reserve = max(60, (deadline + 19) // 20) if margin is None else int(margin)
                if int(seconds) > max(1, deadline - reserve):
                    raise ValueError(ATTEMPTS_REFUSAL)
            words += ["--attempts-budget-sec", str(int(seconds))]
        return words, k > 1 or swarm

    @staticmethod
    def _parse_critic(critic, model, effort, budget, tokens, deadline, agent_model, arm, profile):
        words = []
        if critic is not None:
            if critic not in ("on", "off"):
                raise ValueError("critic must be on or off")
            words += ["--critic", critic]
        if critic == "on" and deadline is None:
            raise ValueError("critic needs deadline_sec")
        if critic == "on" and (arm in ("T", "T-int") or profile == "society"):
            raise ValueError("critic needs a single-agent run")
        if model is not None:
            if not isinstance(model, str) or not re.fullmatch(r"(openai|anthropic|google|gemini)/[A-Za-z0-9][A-Za-z0-9._:@/-]{0,99}", model) \
                    or not isinstance(agent_model, str) or model.partition("/")[0] != agent_model.partition("/")[0]:
                raise ValueError("critic_model must name a model from the agent vendor")
            words += ["--critic-model", model]
        if effort is not None:
            if effort not in EFFORTS:
                raise ValueError("critic_effort must be low, medium, high, xhigh or max")
            words += ["--critic-effort", effort]
        for name, value, limit in (("critic_budget_sec", budget, (2**31 - 1 - 15000) // 1000),
                                   ("critic_max_tokens", tokens, 2**53 - 1)):
            if value is None:
                continue
            if isinstance(value, bool) or not isinstance(value, (int, str)) \
                    or isinstance(value, str) and not re.fullmatch(r"[1-9][0-9]{0,15}", value) \
                    or not 1 <= int(value) <= limit:
                raise ValueError(name + " must be a positive whole number within range")
            words += ["--" + name.replace("_", "-"), str(value)]
        return words

    @staticmethod
    def _check_arm(arm, profile, integrator, parts_file, parts_sha256, width, seats):
        if isinstance(arm, str) and arm == "SK":
            raise ValueError("arm SK is refused: use attempts separately from registered arms, with a valid count and budgets")
        if not isinstance(arm, str) or arm not in ARMS:
            raise ValueError("arm must be S1, T or T-int")
        if arm == "S1":
            if profile == "society" or any(v is not None for v in (integrator, parts_file, parts_sha256, width, seats)):
                raise ValueError("arm S1 takes no team kwarg and no society profile")
        elif arm == "T":
            if profile != "society" or integrator != "rewrite":
                raise ValueError("arm T needs profile=society and society_integrator=rewrite")
        elif profile != "society" or integrator != "verifier-only":
            raise ValueError("arm T-int needs profile=society and society_integrator=verifier-only")

    @staticmethod
    def _parse_society(profile, integrator, parts_file, parts_sha256, width, seats):
        """The entry's team flags as argv words, and the parts file's bytes: ([], None) when no team kwarg is set."""
        if integrator is None and parts_file is None and parts_sha256 is None and width is None and seats is None:
            return [], None
        if profile != "society":
            raise ValueError("society_integrator, society_parts_file, society_parts_sha256, society_width and society_seats"
                             " need profile=society")
        words = []
        if integrator is not None:
            if integrator not in ("rewrite", "verifier-only") or not isinstance(integrator, str):
                raise ValueError("society_integrator must be rewrite or verifier-only")
            words += ["--society-integrator", integrator]
        if width is not None:
            if isinstance(width, bool) or not isinstance(width, (int, str)) \
                    or (isinstance(width, str) and not (width.isascii() and width.isdecimal())) \
                    or not 1 <= int(width) <= SOCIETY_MAX_WIDTH:
                raise ValueError(f"society_width must be a whole number from 1 to {SOCIETY_MAX_WIDTH}")
            words += ["--society-width", str(int(width))]
        if seats is not None:
            if isinstance(seats, bool) or not isinstance(seats, (int, str)) \
                    or (isinstance(seats, str) and not (seats.isascii() and seats.isdecimal())) \
                    or not 1 <= int(seats) <= SOCIETY_MAX_SEATS:
                raise ValueError(f"society_seats must be a whole number from 1 to {SOCIETY_MAX_SEATS}")
            words += ["--society-seats", str(int(seats))]
        if parts_sha256 is not None and (not isinstance(parts_sha256, str) or not re.fullmatch(r"[0-9a-fA-F]{64}", parts_sha256)):
            raise ValueError("society_parts_sha256 must be 64 hex digits")
        if parts_file is None:
            if parts_sha256 is not None:
                raise ValueError("society_parts_sha256 needs society_parts_file")
            return words, None
        # Only a regular file of at most 1 MiB is read, so a pipe or a device can neither hang nor fill memory.
        if not isinstance(parts_file, (str, os.PathLike)):
            raise ValueError("society_parts_file must be a readable file")
        try:
            info = os.stat(parts_file)
            readable = stat.S_ISREG(info.st_mode)
            data = Path(parts_file).read_bytes() if readable and info.st_size <= SOCIETY_PARTS_FILE_MAX_BYTES else None
        except (OSError, TypeError, ValueError):
            raise ValueError("society_parts_file must be a readable file") from None
        if not readable:
            raise ValueError("society_parts_file must be a regular file")
        if data is None or len(data) > SOCIETY_PARTS_FILE_MAX_BYTES:
            raise ValueError("society_parts_file must be 1 MiB or less")
        digest = hashlib.sha256(data).hexdigest()
        if parts_sha256 is not None and parts_sha256.lower() != digest:
            raise ValueError("society_parts_sha256 does not match society_parts_file")
        OmegaAgent._check_parts(data)
        return words + ["--society-parts-file", PARTS, "--society-parts-sha256", digest], data

    @staticmethod
    def _check_parts(data):
        """The parts file's shape, as the entry checks it (the entry also checks each owner against the deployed team)."""
        try:
            parsed = json.loads(data.decode("utf-8"))
        except ValueError:
            raise ValueError("society_parts_file must be UTF-8 JSON") from None
        if not isinstance(parsed, dict) or set(parsed) - {"parts"}:
            raise ValueError("society_parts_file must be an object with parts and nothing else")
        parts = parsed.get("parts")
        if not isinstance(parts, list) or not 1 <= len(parts) <= SOCIETY_MAX_PARTS:
            raise ValueError(f"society_parts_file must list 1 to {SOCIETY_MAX_PARTS} parts")
        goals = set()
        for part in parts:
            if not isinstance(part, dict) or set(part) - {"goal", "owner"}:
                raise ValueError("society_parts_file has a part that is not an object with a goal and an optional owner")
            goal = part.get("goal")
            if not isinstance(goal, str) or not goal.strip(JS_WHITESPACE):
                raise ValueError("society_parts_file has a part with no goal")
            key = re.sub(r"[^a-z0-9]+", " ", goal.strip(JS_WHITESPACE).lower()).strip()
            if key in goals:
                raise ValueError("society_parts_file has two parts with the same goal")
            goals.add(key)
            if "owner" in part and not isinstance(part["owner"], str):
                raise ValueError("society_parts_file has a part whose owner is not text")

    @staticmethod
    def name():
        return "omega"

    def version(self):
        return self._version

    async def install(self, environment):
        if not (self.omega_dir / "dist/index.js").is_file():
            raise ValueError("omega_dir must contain a built agent-harness deploy folder")
        await self.ensure_system_dependencies(environment, ("curl",))
        await self.exec_as_agent(environment, command="set -euo pipefail; " + nvm_node_install_snippet())
        # Only this adapter's install directory is replaced; upload_dir gets an absent destination.
        await self.exec_as_root(environment, command=f"rm -rf -- {REMOTE} && mkdir -p /installed-agent")
        await environment.upload_dir(str(self.omega_dir), REMOTE)
        await environment.upload_file(Path(__file__).with_name("omega-critic.mjs"), REMOTE + "/omega-critic.mjs")
        await environment.upload_file(Path(__file__).with_name("omega-entry.mjs"), ENTRY)
        await self.exec_as_root(environment, command=f"test -f {REMOTE}/dist/index.js && chmod -R a+rX {REMOTE}")
        if environment.default_user is not None:
            await self.exec_as_root(environment, command=f"chown -R {shlex.quote(str(environment.default_user))} {REMOTE}")

    def populate_context_post_run(self, context):
        """Publish exact usage as scalars and merge emitted lower bounds and integrity flags into Omega metadata.

        A call updates only fields it emits; omitted fields are not cleared.
        """
        try:
            result = json.loads((self.logs_dir / "omega-result.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return
        if not isinstance(result, dict):
            return
        omega = {}
        usage = result.get("usage")
        if isinstance(usage, dict):
            lower_bounds = {}
            for source, target, flag in (("inputTokens", "n_input_tokens", "tokensLowerBound"),
                                         ("outputTokens", "n_output_tokens", "tokensLowerBound"),
                                         ("costUsd", "cost_usd", "costUsdLowerBound")):
                value = usage.get(source)
                if usage.get(flag) is True:
                    lower_bounds[flag] = True
                    numeric = type(value) is int or (source == "costUsd" and type(value) is float and math.isfinite(value))
                    if numeric and value >= 0:
                        lower_bounds[source] = value
                elif value is not None:
                    setattr(context, target, value)
            unknown_calls = usage.get("callsWithUnknownTokens")
            if lower_bounds.get("tokensLowerBound") and type(unknown_calls) is int and unknown_calls >= 0:
                lower_bounds["callsWithUnknownTokens"] = unknown_calls
            if lower_bounds:
                omega["usage"] = lower_bounds
        attempts = result.get("attempts")
        if isinstance(attempts, dict) and attempts.get("pristineChanged") is True:
            omega["attempts"] = {"pristineChanged": True}
        if omega:
            metadata = dict(context.metadata or {})
            existing_omega = metadata.get("omega")
            merged = dict(existing_omega) if isinstance(existing_omega, dict) else {}
            for section, fields in omega.items():
                previous = merged.get(section)
                merged[section] = {**(previous if isinstance(previous, dict) else {}), **fields}
            context.metadata = {**metadata, "omega": merged}

    async def run(self, instruction, environment, context):
        try:
            from omega_mcp import harbor_mcp_to_omega
        except ImportError:
            servers = None
        else:
            try:
                servers = harbor_mcp_to_omega(self.mcp_servers)
            except ValueError:
                raise ValueError("Invalid MCP server configuration") from None
        mcp_path = REMOTE + "/mcp-config.json" if isinstance(servers, list) else None
        if self.private_copies and mcp_path is not None:
            raise ValueError(ATTEMPTS_REFUSAL)
        parts_path = PARTS if self.society_parts is not None else None
        instruction_path = REMOTE + "/instruction.txt"
        with tempfile.TemporaryDirectory(prefix="omega-harbor-") as tmp:
            local = Path(tmp) / "instruction.txt"
            local.write_text(self.render_instruction(instruction), encoding="utf-8")
            await environment.upload_file(local, instruction_path)
            if mcp_path is not None:
                config = Path(tmp) / "mcp-config.json"
                config.write_text(json.dumps(servers), encoding="utf-8")
                await environment.upload_file(config, mcp_path)
            if parts_path is not None:
                parts = Path(tmp) / "society-parts.json"
                parts.write_bytes(self.society_parts)
                await environment.upload_file(parts, parts_path)
        readable = shlex.join([instruction_path] + ([mcp_path] if mcp_path is not None else [])
                              + ([parts_path] if parts_path is not None else []))
        await self.exec_as_root(environment, command=f"chmod a+r {readable}")
        logs = self.environment_logs_dir
        args = shlex.join(["node", ENTRY, "--instruction-file", instruction_path,
                           "--model", self.model, "--profile", self.profile,
                           "--result", str(logs / "omega-result.json")]
                          + (["--effort", self.effort] if self.effort is not None else [])
                          + (["--arm", self.arm] if self.arm is not None else [])
                          + ({"on": ["--write-guard"], "off": ["--no-write-guard"]}.get(self.write_guard, []))
                          + (["--mcp-config", mcp_path] if mcp_path is not None else [])
                          + (["--skills-dir", str(self.skills_dir)] if self.skills_dir else [])
                          + self.attempt_args + self.society_args + self.critic_args)
        await self.exec_as_agent(environment, command=(
            f'. ~/.nvm/nvm.sh && NODE_OPTIONS="${{NODE_OPTIONS:---max-old-space-size=1536}}" {args} --workdir "$PWD" '
            f'> {shlex.quote(str(logs / "omega-stdout.txt"))} 2>&1'))
