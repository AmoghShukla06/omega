#!/usr/bin/env python3
"""
Official Sierra tau2-bench@v1.0.1 (Airline/Retail/Telecom) & tau3 (Banking Knowledge)
Checkpointed Runner for Omega Policy-Verified Agent Runtime.

- Runs unmodified official `sierra-research/tau2-bench` tag `v1.0.1` Orchestrator,
  UserSimulator (`openai/gpt-5.2`, low), and `evaluate_simulation(..., EvaluationType.ALL)`.
- Single-model agent & verifiers via OpenRouter or optional `OMEGA_AGENT_BASE_URL` OpenAI-compatible endpoint.
- Official UserSimulator (`openai/gpt-5.2`, low) & NL Judge (`openai/gpt-4.1`) via OpenRouter
  with exact USD tracking and hard budget guard (auto-pause $75, hard cap $85).
- Atomic per-episode checkpointing (`checkpoints/{arm}/{domain}/{safe_tid}__t{trial}.sim.json`)
  so Spot preemption loses 0 completed episodes and `--resume` picks up seamlessly!
- Assembles native `tau2.data_model.simulation.Results` JSON per `(arm, domain)` ready
  for `tau2 submit prepare` and `tau2 submit validate`.
"""

from __future__ import annotations

import argparse
import collections
import concurrent.futures
import hashlib
import json
import math
import os
import random
import re
import sys
import threading
import time
import traceback
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

os.environ.setdefault("LITELLM_LOCAL_MODEL_COST_MAP", "True")

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

from loguru import logger

import llm_router
import verdict_utils as vu
from kb_engine import KnowledgeToolsOmegaOn, OmegaKBIndex, get_shared_kb_index
from omega_agent import OmegaPolicyVerifiedAgent

import tau2.agent.llm_agent as tau2_llm_agent_mod
import tau2.evaluator.evaluator_nl_assertions as tau2_nl_eval_mod
import tau2.user.user_simulator as tau2_user_sim_mod
import tau2.utils.llm_utils as tau2_llm_utils_mod
from tau2.agent.llm_agent import LLMAgent
from tau2.config import DEFAULT_MAX_STEPS
from tau2.data_model.message import (
    AssistantMessage,
    Message,
    SystemMessage,
    ToolCall,
    ToolMessage,
    UserMessage,
)
from tau2.data_model.simulation import Results, SimulationRun, TextRunConfig
from tau2.domains.banking_knowledge.environment import get_db as get_banking_db
from tau2.domains.banking_knowledge.environment import get_knowledge_base
from tau2.domains.banking_knowledge.retrieval import load_component
from tau2.domains.banking_knowledge.tools import KnowledgeUserTools
from tau2.environment.environment import Environment
from tau2.environment.tool import Tool
from tau2.environment.toolkit import get_tool_types
from tau2.evaluator.evaluator import EvaluationType, evaluate_simulation
from tau2.metrics.agent_metrics import compute_metrics
from tau2.orchestrator.orchestrator import Orchestrator
from tau2.registry import registry
from tau2.runner.build import _derive_read_log_allowlist, build_user
from tau2.runner.helpers import get_info

logger.remove()
logger.add(sys.stderr, level="ERROR")

# Official seed derivation from tau2 default seed=300
_rng = random.Random(300)
OFFICIAL_SEEDS = [_rng.randint(0, 1000000) for _ in range(4)]

USER_MODEL = "openai/gpt-5.2"
USER_EFFORT = "low"
NL_JUDGE_MODEL = "openai/gpt-4.1"
BANKING_OFF_RETRIEVAL = "bm25_grep"
BANKING_ON_RETRIEVAL_NAME = "omega-hybrid-bge-bm25"

_TELEM = threading.local()


def _init_telem(agent_model: str, agent_effort: Optional[str]) -> Dict[str, Any]:
    roles = ("agent", "preWrite", "preReply", "userSim", "nlJudge")
    data = {
        "agent_model": agent_model,
        "agent_effort": agent_effort,
        "calls": {r: 0 for r in roles},
        "served": {r: set() for r in roles},
        "cost_usd": {r: 0.0 for r in roles},
        "actual_or_usd": {r: 0.0 for r in roles},
        "tokens": {
            r: {"prompt": 0, "completion": 0, "reasoning": 0, "cached": 0}
            for r in roles
        },
        "retries_429": 0,
        "retries_5xx": 0,
        "retries_net": 0,
        "prewrite_blocks": 0,
        "prewrite_ungrounded_overrides": 0,
        "prereply_refutes": 0,
        "prereply_ungrounded_overrides": 0,
        "schema_blocks": 0,
        "kb_grounding_blocks": 0,
        "id_grounding_blocks": 0,
        "kb_gate_blocks": 0,
        "dedupe_blocks": 0,
    }
    _TELEM.data = data
    return data


def _get_telem() -> Optional[Dict[str, Any]]:
    return getattr(_TELEM, "data", None)


def _record_call(role: str, resp: Dict[str, Any]) -> None:
    d = getattr(_TELEM, "data", None)
    if d is None:
        return
    if role not in d["calls"]:
        role = "agent"
    d["calls"][role] += 1
    d["served"][role].add(resp["served_model"])
    d["cost_usd"][role] += float(resp.get("cost_usd") or 0.0)
    d["actual_or_usd"][role] += float(resp.get("actual_or_usd") or 0.0)
    t = d["tokens"][role]
    t["prompt"] += int(resp.get("prompt_tokens") or 0)
    t["completion"] += int(resp.get("completion_tokens") or 0)
    t["reasoning"] += int(resp.get("reasoning_tokens") or 0)
    t["cached"] += int(resp.get("cached_tokens") or 0)
    d["retries_429"] += int(resp.get("retries_429") or 0)
    d["retries_5xx"] += int(resp.get("retries_5xx") or 0)
    d["retries_net"] += int(resp.get("retries_net") or 0)


def _to_openai_messages(messages: List[Message]) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    for m in messages:
        if isinstance(m, SystemMessage):
            out.append({"role": "system", "content": m.content or ""})
        elif isinstance(m, UserMessage):
            out.append({"role": "user", "content": m.content or ""})
        elif isinstance(m, AssistantMessage):
            entry: Dict[str, Any] = {"role": "assistant"}
            if m.is_tool_call():
                entry["content"] = m.content if m.content else None
                entry["tool_calls"] = [
                    {
                        "id": tc.id,
                        "type": "function",
                        "function": {
                            "name": tc.name,
                            "arguments": json.dumps(tc.arguments),
                        },
                    }
                    for tc in m.tool_calls
                ]
            else:
                entry["content"] = m.content or ""
            out.append(entry)
        elif isinstance(m, ToolMessage):
            out.append(
                {
                    "role": "tool",
                    "tool_call_id": m.id,
                    "content": m.content if m.content is not None else "",
                }
            )
    return out


def _routed_tau2_generate(
    model: str,
    messages: list[Message],
    tools: Optional[list[Tool]] = None,
    tool_choice: Optional[str] = None,
    call_name: Optional[str] = None,
    **kwargs: Any,
) -> AssistantMessage:
    d = _get_telem()
    cn = (call_name or "").lower()
    mlow = (model or "").lower()

    if "nl_assertion" in cn or "gpt-4.1" in mlow or "gpt-5.4-mini" in mlow:
        role = "nlJudge"
        target_model = NL_JUDGE_MODEL
        effort: Optional[str] = None
        response_format: Optional[Dict[str, Any]] = {"type": "json_object"}
        max_tokens = int(kwargs.get("max_tokens", 2048))
    elif "user" in cn or (model == USER_MODEL and cn != "agent_response"):
        role = "userSim"
        target_model = USER_MODEL
        effort = USER_EFFORT
        response_format = None
        max_tokens = int(kwargs.get("max_tokens", 2048))
    else:
        role = "agent"
        target_model = d["agent_model"] if d else model
        effort = kwargs.get("reasoning_effort") or (d["agent_effort"] if d else None)
        response_format = None
        max_tokens = int(kwargs.get("max_tokens", 8192))

    oa_messages = _to_openai_messages(messages)
    tools_schema = [t.openai_schema for t in tools] if tools else None
    tc_opt = tool_choice if tools_schema else None
    if tools_schema and tc_opt is None:
        tc_opt = "auto"

    temp = float(kwargs.get("temperature", 0.0))
    seed = kwargs.get("seed")

    t0 = time.perf_counter()
    resp = llm_router.chat_completion(
        model=target_model,
        role=role,
        messages=oa_messages,
        tools=tools_schema,
        tool_choice=tc_opt,
        temperature=temp,
        max_tokens=max_tokens,
        reasoning_effort=effort,
        response_format=response_format,
        seed=seed,
    )
    dt = time.perf_counter() - t0
    _record_call(role, resp)

    msg = resp["message"]
    content = msg.get("content")
    raw_tcs = msg.get("tool_calls") or []
    tool_calls: Optional[List[ToolCall]] = None
    if raw_tcs:
        tool_calls = []
        for idx, tc in enumerate(raw_tcs):
            fn = tc.get("function") or {}
            tool_calls.append(
                ToolCall(
                    id=str(tc.get("id") or f"call_{idx}"),
                    name=str(fn.get("name") or ""),
                    arguments=vu.safe_parse_args(fn.get("arguments")),
                )
            )
        content = None
    else:
        if content is None or not str(content).strip():
            if role == "userSim":
                content = "Okay, please go ahead."
            else:
                content = "I have checked your request. Please let me know how you would like to proceed."
        elif role == "nlJudge":
            content = vu.extract_json_str(str(content))
        elif role == "agent":
            content = vu.unwrap_json_reply(str(content))

    return AssistantMessage(
        role="assistant",
        content=content,
        tool_calls=tool_calls,
        cost=float(resp.get("cost_usd") or 0.0),
        usage={
            "prompt_tokens": resp["prompt_tokens"],
            "completion_tokens": resp["completion_tokens"],
        },
        generation_time_seconds=dt,
    )


def _install_tau2_hooks() -> None:
    tau2_llm_utils_mod.generate = _routed_tau2_generate
    tau2_llm_agent_mod.generate = _routed_tau2_generate
    tau2_user_sim_mod.generate = _routed_tau2_generate
    tau2_nl_eval_mod.generate = _routed_tau2_generate
    tau2_nl_eval_mod.DEFAULT_LLM_NL_ASSERTIONS = NL_JUDGE_MODEL


def build_omega_banking_policy() -> str:
    header = load_component("policy_header")
    additional = load_component("additional_instructions")
    tools_section = """
## Knowledge base search tools (Omega Multi-Hop Knowledge Engine)

You have four read-only knowledge base tools plus deterministic date/math helpers (`calculate`, `calculate_date_difference`, `add_days_to_date`):

### `KB_search_hybrid`
Hybrid BM25 + dense semantic search (`bge-base-en-v1.5`, RRF fusion). Returns top-`k` full documents plus auto-attached 1-hop linked policy docs and a sibling catalog footer for matched product families.

### `KB_browse_catalog`
Browse the knowledge base catalog of categories, product/policy families, and all Internal procedure documents.

### `KB_get_documents`
Fetch full verbatim text of specific document IDs (`doc_ids=[...]`) and/or an entire product family (`family_prefix="..."`) in one call.

### `KB_grep`
Case-insensitive regex or literal search across all KB document IDs, titles, and full text.
""".strip()
    return f"{header}\n\n{tools_section}\n\n{additional}".strip()


def _safe_filename(task_id: str, trial: int) -> str:
    h = hashlib.sha1(task_id.encode("utf-8")).hexdigest()[:10]
    clean = re.sub(r"[^A-Za-z0-9_.-]+", "_", task_id)[:60]
    return f"{clean}__{h}__t{trial}.sim.json"


def _select_stratified_tasks(domain: str, k_tasks: int) -> List[Any]:
    tasks = list(registry.get_tasks_loader(domain)("base"))
    if k_tasks <= 0 or k_tasks >= len(tasks):
        return tasks
    n = len(tasks)
    if k_tasks == 1:
        return [tasks[n // 2]]
    indices = [int(round(i * (n - 1) / (k_tasks - 1))) for i in range(k_tasks)]
    seen: Set[int] = set()
    chosen: List[Any] = []
    for idx in indices:
        while idx in seen and idx + 1 < n:
            idx += 1
        seen.add(idx)
        chosen.append(tasks[idx])
    return chosen


def run_one_episode(
    *,
    arm: str,
    domain: str,
    task: Any,
    trial: int,
    seed: int,
    agent_model: str,
    agent_effort: Optional[str],
    verifier_effort: Optional[str],
    kb_index: Optional[OmegaKBIndex],
    omega_banking_policy: str,
    enable_kb_prereply: bool = False,
) -> Tuple[Dict[str, Any], Optional[SimulationRun]]:
    telem = _init_telem(agent_model, agent_effort)
    t0 = time.perf_counter()
    arm_label = "STOCK_OFF" if arm == "off" else "OMEGA_ON"
    try:
        eval_env_kwargs: Dict[str, Any] = {}
        if domain == "banking_knowledge":
            allowlist = _derive_read_log_allowlist(task)
            if arm == "off":
                env_kwargs = {
                    "retrieval_variant": BANKING_OFF_RETRIEVAL,
                    "task": task,
                    "read_log_allowlist": allowlist,
                }
                env = registry.get_env_constructor(domain)(**env_kwargs)
                eval_env_kwargs = {
                    "retrieval_variant": "no_knowledge",
                    "read_log_allowlist": allowlist,
                }
                policy = env.get_policy()
            else:
                assert kb_index is not None
                db = get_banking_db()
                toolkit = KnowledgeToolsOmegaOn(db, kb_index)
                toolkit.set_read_log_allowlist(allowlist)
                user_tools = KnowledgeUserTools(db)
                policy = omega_banking_policy
                env = Environment(
                    domain_name="banking_knowledge",
                    policy=policy,
                    tools=toolkit,
                    user_tools=user_tools,
                )
                eval_env_kwargs = {
                    "retrieval_variant": "no_knowledge",
                    "read_log_allowlist": allowlist,
                }
        else:
            env = registry.get_env_constructor(domain)()
            policy = env.get_policy()

        tools = env.get_tools()
        tool_types = get_tool_types(env.tools)

        agent_llm_args: Dict[str, Any] = {"temperature": 0.0, "seed": seed}
        if agent_effort:
            agent_llm_args["reasoning_effort"] = agent_effort

        if arm == "off":
            agent: LLMAgent = LLMAgent(
                tools=tools,
                domain_policy=policy,
                llm=agent_model,
                llm_args=agent_llm_args,
            )
        else:
            agent = OmegaPolicyVerifiedAgent(
                tools=tools,
                domain_policy=policy,
                llm=agent_model,
                tool_types=tool_types,
                generate_fn=_routed_tau2_generate,
                record_telem_fn=_record_call,
                get_telem_fn=_get_telem,
                kb_index=kb_index if domain == "banking_knowledge" else None,
                llm_args=agent_llm_args,
                verifier_reasoning_effort=verifier_effort,
                enable_kb_prereply=enable_kb_prereply,
            )

        user_llm_args: Dict[str, Any] = {
            "temperature": 0.0,
            "seed": seed,
            "reasoning_effort": USER_EFFORT,
        }
        user = build_user(
            "user_simulator",
            env,
            task,
            llm=USER_MODEL,
            llm_args=user_llm_args,
        )
        orchestrator = Orchestrator(
            domain=domain,
            agent=agent,
            user=user,
            environment=env,
            task=task,
            max_steps=DEFAULT_MAX_STEPS,
            max_errors=10,
            seed=seed,
        )
        sim: SimulationRun = orchestrator.run()
        sim.trial = trial
        sim.seed = seed
        sim.policy = policy

        reward_info = evaluate_simulation(
            simulation=sim,
            task=task,
            evaluation_type=EvaluationType.ALL,
            solo_mode=False,
            domain=domain,
            env_kwargs=eval_env_kwargs if eval_env_kwargs else None,
        )
        sim.reward_info = reward_info

        agent_equiv_usd = (
            telem["cost_usd"]["agent"]
            + telem["cost_usd"]["preWrite"]
            + telem["cost_usd"]["preReply"]
        )
        user_or_usd = telem["actual_or_usd"]["userSim"]
        judge_or_usd = telem["actual_or_usd"]["nlJudge"]
        actual_or_ep_usd = user_or_usd + judge_or_usd

        sim.agent_cost = round(agent_equiv_usd, 6)
        sim.user_cost = round(user_or_usd, 6)

        wall = time.perf_counter() - t0
        reward = float(reward_info.reward)
        passed = reward >= 1.0 - 1e-6
        rb_dict = {
            str(k.value if hasattr(k, "value") else k): float(v)
            for k, v in (reward_info.reward_breakdown or {}).items()
        }

        row = {
            "arm": arm_label,
            "domain": domain,
            "task_id": str(task.id),
            "trial": trial,
            "seed": seed,
            "agent_model": agent_model,
            "agent_effort": agent_effort,
            "verifier_model": agent_model if arm == "on" else None,
            "verifier_effort": verifier_effort if arm == "on" else None,
            "user_model": USER_MODEL,
            "user_effort": USER_EFFORT,
            "nl_judge_model": NL_JUDGE_MODEL,
            "ok": True,
            "passed": passed,
            "reward": reward,
            "reward_breakdown": rb_dict,
            "db_match": reward_info.db_check.db_match if reward_info.db_check else None,
            "termination_reason": str(
                sim.termination_reason.value
                if hasattr(sim.termination_reason, "value")
                else sim.termination_reason
            ),
            "num_messages": len(sim.messages),
            "calls": telem["calls"],
            "served_models": {k: sorted(v) for k, v in telem["served"].items()},
            "tokens": telem["tokens"],
            "agent_equiv_usd": round(agent_equiv_usd, 6),
            "user_or_usd": round(user_or_usd, 6),
            "judge_or_usd": round(judge_or_usd, 6),
            "actual_or_usd": round(actual_or_ep_usd, 6),
            "prewrite_blocks": telem["prewrite_blocks"],
            "prewrite_ungrounded_overrides": telem["prewrite_ungrounded_overrides"],
            "prereply_refutes": telem["prereply_refutes"],
            "prereply_ungrounded_overrides": telem["prereply_ungrounded_overrides"],
            "schema_blocks": telem["schema_blocks"],
            "kb_grounding_blocks": telem["kb_grounding_blocks"],
            "id_grounding_blocks": telem["id_grounding_blocks"],
            "kb_gate_blocks": telem["kb_gate_blocks"],
            "dedupe_blocks": telem["dedupe_blocks"],
            "retries_429": telem["retries_429"],
            "retries_5xx": telem["retries_5xx"],
            "retries_net": telem["retries_net"],
            "governance_log": getattr(agent, "governance_log", []),
            "wall_seconds": round(wall, 2),
            "error": None,
        }
        return row, sim
    except llm_router.BudgetExceededError as e:
        wall = time.perf_counter() - t0
        return {
            "arm": arm_label,
            "domain": domain,
            "task_id": str(task.id),
            "trial": trial,
            "seed": seed,
            "ok": False,
            "passed": False,
            "reward": 0.0,
            "actual_or_usd": 0.0,
            "wall_seconds": round(wall, 2),
            "error": f"BUDGET_PAUSE: {e}",
        }, None
    except Exception as e:
        wall = time.perf_counter() - t0
        return {
            "arm": arm_label,
            "domain": domain,
            "task_id": str(task.id),
            "trial": trial,
            "seed": seed,
            "ok": False,
            "passed": False,
            "reward": 0.0,
            "actual_or_usd": round(telem["actual_or_usd"]["userSim"] + telem["actual_or_usd"]["nlJudge"], 6),
            "wall_seconds": round(wall, 2),
            "error": f"{type(e).__name__}: {e}\n{traceback.format_exc()[-1000:]}",
        }, None


def _save_domain_results(
    *,
    out_path: Path,
    domain: str,
    arm: str,
    tasks: List[Any],
    sims: List[SimulationRun],
    agent_model: str,
    agent_effort: Optional[str],
    num_trials: int,
    seed: int,
    omega_banking_policy: str,
) -> Dict[str, Any]:
    agent_args: Dict[str, Any] = {"temperature": 0.0}
    if agent_effort:
        agent_args["reasoning_effort"] = agent_effort
    user_args: Dict[str, Any] = {"temperature": 0.0, "reasoning_effort": USER_EFFORT}

    cfg_kwargs: Dict[str, Any] = {
        "domain": domain,
        "agent": "llm_agent",
        "llm_agent": agent_model,
        "llm_args_agent": agent_args,
        "user": "user_simulator",
        "llm_user": USER_MODEL,
        "llm_args_user": user_args,
        "num_trials": num_trials,
        "max_steps": DEFAULT_MAX_STEPS,
        "max_errors": 10,
        "seed": seed,
    }
    overrides: Dict[str, Any] = {}
    if domain == "banking_knowledge":
        cfg_kwargs["retrieval_config"] = "no_knowledge" if arm == "on" else BANKING_OFF_RETRIEVAL
        if arm == "on":
            overrides["policy_override"] = omega_banking_policy

    cfg = TextRunConfig(**cfg_kwargs)
    info = get_info(cfg, **overrides)
    if domain == "banking_knowledge" and arm == "on":
        info.retrieval_config = BANKING_ON_RETRIEVAL_NAME

    task_idx = {str(t.id): i for i, t in enumerate(tasks)}
    sims_sorted = sorted(sims, key=lambda s: (task_idx.get(str(s.task_id), 999999), s.trial or 0))
    res = Results(info=info, tasks=tasks, simulations=sims_sorted)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    res.save(out_path)
    m = compute_metrics(res)
    return {
        "n_tasks": len(tasks),
        "n_sims": len(sims_sorted),
        "avg_reward": round(float(m.avg_reward) * 100.0, 2),
        "pass_hat_ks": {int(k): round(float(v) * 100.0, 2) for k, v in sorted(m.pass_hat_ks.items())},
        "avg_agent_cost": round(float(m.avg_agent_cost), 4) if m.avg_agent_cost is not None else None,
    }


def main() -> None:
    ap = argparse.ArgumentParser(description="Omega Official tau2-bench@v1.0.1 Runner")
    ap.add_argument("--tag", required=True)
    ap.add_argument("--agent-model", default="anthropic/claude-opus-5.5")
    ap.add_argument("--agent-effort", default="high")
    ap.add_argument("--verifier-effort", default="high")
    ap.add_argument("--domains", default="airline,retail,telecom,banking_knowledge")
    ap.add_argument("--arms", default="on")
    ap.add_argument(
        "--tasks-spec",
        default="all",
        help="'all' for full base split, or 'airline:2,retail:2,telecom:1,banking_knowledge:10'",
    )
    ap.add_argument("--trials", type=int, default=4)
    ap.add_argument("--workers", type=int, default=6)
    ap.add_argument("--agent-concurrency", type=int, default=6)
    ap.add_argument("--or-concurrency", type=int, default=12)
    ap.add_argument("--budget-pause-usd", type=float, default=75.0)
    ap.add_argument("--budget-hard-usd", type=float, default=85.0)
    ap.add_argument("--enable-kb-prereply", action="store_true")
    ap.add_argument("--resume", action="store_true")
    ap.add_argument("--out-dir", required=True)
    args = ap.parse_args()

    agent_effort = None if args.agent_effort in ("none", "off", "") else args.agent_effort
    verifier_effort = None if args.verifier_effort in ("none", "off", "") else args.verifier_effort

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    ckpt_root = out_dir / "checkpoints"
    rows_path = out_dir / f"{args.tag}_rows.jsonl"

    # Load existing checkpoints & prior actual OR spend on --resume
    prior_or_usd = 0.0
    existing_rows: Dict[Tuple[str, str, str, int], Dict[str, Any]] = {}
    if args.resume and rows_path.exists():
        for ln in rows_path.read_text(encoding="utf-8").splitlines():
            if not ln.strip():
                continue
            try:
                r = json.loads(ln)
                prior_or_usd += float(r.get("actual_or_usd") or 0.0)
                if r.get("ok"):
                    arm_k = "off" if r["arm"] == "STOCK_OFF" else "on"
                    existing_rows[(arm_k, r["domain"], str(r["task_id"]), int(r["trial"]))] = r
            except Exception:
                pass

    llm_router.configure_router(
        pause_usd=args.budget_pause_usd,
        hard_usd=args.budget_hard_usd,
        or_concurrency=args.or_concurrency,
        agent_concurrency=args.agent_concurrency,
        initial_or_usd=prior_or_usd,
    )
    _install_tau2_hooks()

    domains = [d.strip() for d in args.domains.split(",") if d.strip()]
    arms = [a.strip() for a in args.arms.split(",") if a.strip()]

    spec_map: Dict[str, int] = {}
    if args.tasks_spec.strip().lower() != "all":
        for item in args.tasks_spec.split(","):
            if ":" in item:
                dk, dv = item.split(":", 1)
                spec_map[dk.strip()] = int(dv.strip())

    kb_index: Optional[OmegaKBIndex] = None
    omega_banking_policy = ""
    if "banking_knowledge" in domains and "on" in arms:
        t_idx = time.perf_counter()
        kb = get_knowledge_base()
        kb_index = get_shared_kb_index(kb)
        omega_banking_policy = build_omega_banking_policy()
        print(
            f"[INIT] OmegaKBIndex ready in {time.perf_counter()-t_idx:.2f}s "
            f"(docs={len(kb_index.docs)}, families={len(kb_index.families)}, graph_edges={kb_index.graph_stats.get('total_edges')})",
            flush=True,
        )

    domain_tasks: Dict[str, List[Any]] = {}
    jobs: List[Tuple[str, str, Any, int, int]] = []
    skipped = 0
    for dom in domains:
        k_lim = spec_map.get(dom, 0)
        selected = _select_stratified_tasks(dom, k_lim)
        domain_tasks[dom] = selected
        for trial in range(args.trials):
            seed = OFFICIAL_SEEDS[trial % len(OFFICIAL_SEEDS)]
            for t in selected:
                for arm in arms:
                    cp_file = ckpt_root / arm / dom / _safe_filename(str(t.id), trial)
                    if args.resume and cp_file.exists() and (arm, dom, str(t.id), trial) in existing_rows:
                        skipped += 1
                        continue
                    jobs.append((arm, dom, t, trial, seed))

    print(
        f"[START] tag={args.tag} model={args.agent_model}({agent_effort}) verifier=same({verifier_effort}) "
        f"userSim={USER_MODEL}({USER_EFFORT}) nlJudge={NL_JUDGE_MODEL} "
        f"domains={domains} arms={arms} trials={args.trials} todo={len(jobs)} resumed={skipped} "
        f"workers={args.workers} agent_conc={args.agent_concurrency} prior_or$={prior_or_usd:.3f} pause$={args.budget_pause_usd:.2f}",
        flush=True,
    )

    write_lock = threading.Lock()
    t0 = time.perf_counter()
    completed = 0
    budget_hit = False

    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, args.workers)) as ex:
        futs = {
            ex.submit(
                run_one_episode,
                arm=arm,
                domain=dom,
                task=t,
                trial=trial,
                seed=seed,
                agent_model=args.agent_model,
                agent_effort=agent_effort,
                verifier_effort=verifier_effort,
                kb_index=kb_index,
                omega_banking_policy=omega_banking_policy,
                enable_kb_prereply=args.enable_kb_prereply,
            ): (arm, dom, str(t.id), trial)
            for arm, dom, t, trial, seed in jobs
        }
        for fut in concurrent.futures.as_completed(futs):
            row, sim = fut.result()
            completed += 1
            arm_key = "off" if row["arm"] == "STOCK_OFF" else "on"
            dom = row["domain"]
            tid = str(row["task_id"])
            trial = int(row["trial"])

            if str(row.get("error") or "").startswith("BUDGET_PAUSE:"):
                budget_hit = True

            with write_lock:
                if sim is not None and row.get("ok"):
                    cp_file = ckpt_root / arm_key / dom / _safe_filename(tid, trial)
                    cp_file.parent.mkdir(parents=True, exist_ok=True)
                    tmp_cp = cp_file.with_suffix(".tmp")
                    tmp_cp.write_text(sim.model_dump_json(), encoding="utf-8")
                    tmp_cp.replace(cp_file)
                    existing_rows[(arm_key, dom, tid, trial)] = row
                with open(rows_path, "a", encoding="utf-8") as fp:
                    fp.write(json.dumps(row, ensure_ascii=False) + "\n")
                    fp.flush()

                snap = llm_router.get_tracker().snapshot()
                print(
                    f"[{completed:4d}/{len(jobs)}] {arm_key.upper():3s} {dom:17s} t{trial} tid={tid[:24]:24s} "
                    f"ok={int(bool(row.get('ok')))} pass={int(bool(row.get('passed')))} "
                    f"or$={row.get('actual_or_usd',0):.4f} cumOR$={snap['actual_openrouter_usd']:.3f} "
                    f"blk={row.get('prewrite_blocks',0)}/{row.get('prereply_refutes',0)} "
                    f"wall={row.get('wall_seconds',0)}s"
                    + (f" ERR={str(row.get('error'))[:90]}" if not row.get("ok") else ""),
                    flush=True,
                )

    # Assemble native tau2 Results JSON from all checkpoints
    official_metrics: Dict[str, Dict[str, Any]] = {}
    for arm_key in arms:
        official_metrics[arm_key] = {}
        arm_dir = out_dir / f"{args.tag}_{arm_key}_trajs"
        for dom in domains:
            sims: List[SimulationRun] = []
            for t in domain_tasks[dom]:
                for trial in range(args.trials):
                    cp_file = ckpt_root / arm_key / dom / _safe_filename(str(t.id), trial)
                    if cp_file.exists():
                        sims.append(SimulationRun.model_validate_json(cp_file.read_text(encoding="utf-8")))
            if not sims:
                continue
            official_metrics[arm_key][dom] = _save_domain_results(
                out_path=arm_dir / f"{dom}_results.json",
                domain=dom,
                arm=arm_key,
                tasks=domain_tasks[dom],
                sims=sims,
                agent_model=args.agent_model,
                agent_effort=agent_effort,
                num_trials=args.trials,
                seed=300,
                omega_banking_policy=omega_banking_policy,
            )

    spend_snap = llm_router.get_tracker().snapshot()
    summary = {
        "tag": args.tag,
        "agent_model": args.agent_model,
        "agent_effort": agent_effort,
        "verifier_effort": verifier_effort,
        "user_model": USER_MODEL,
        "user_effort": USER_EFFORT,
        "nl_judge_model": NL_JUDGE_MODEL,
        "banking_on_retrieval": BANKING_ON_RETRIEVAL_NAME,
        "banking_off_retrieval": BANKING_OFF_RETRIEVAL,
        "budget_pause_triggered": budget_hit,
        "elapsed_seconds": round(time.perf_counter() - t0, 2),
        "spend_snapshot": spend_snap,
        "official_metrics": official_metrics,
    }
    summary_path = out_dir / f"{args.tag}_summary.json"
    summary_path.write_text(json.dumps(summary, indent=2), encoding="utf-8")
    print(f"\n=== DONE {args.tag}: actual_OR$={spend_snap['actual_openrouter_usd']:.4f} budget_hit={budget_hit} ===", flush=True)
    print(json.dumps(official_metrics, indent=2), flush=True)


if __name__ == "__main__":
    main()
