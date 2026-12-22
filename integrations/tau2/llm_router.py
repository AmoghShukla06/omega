#!/usr/bin/env python3
"""
Dual-Backend OpenAI-Compatible LLM Router with USD Spend Guard & Cost Accounting.

- Supports standard OpenRouter (`OPENROUTER_API_KEY` or `OMEGA_OPENROUTER_KEY_PATH`) for all roles
  (agent, verifiers, UserSimulator, and NL assertions judge) with exact USD tracking and a
  configurable budget guard (`BudgetExceededError`).
- Optionally routes agent & verifier calls to a custom OpenAI-compatible Chat Completions endpoint
  when `OMEGA_AGENT_BASE_URL` is configured (with `OMEGA_AGENT_API_KEY` or `OMEGA_AGENT_KEY_PATH`),
  computing equivalent USD transparently for `SimulationRun.agent_cost`.
"""

from __future__ import annotations

import json
import os
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional

OPENROUTER_URL = os.environ.get(
    "OMEGA_OPENROUTER_URL", "https://openrouter.ai/api/v1/chat/completions"
)

# Fallback USD per 1M tokens (prompt, completion, cache_read) matching packages/core/src/model-list-prices.ts
FALLBACK_PRICES: Dict[str, tuple[float, float, float]] = {
    "openai/gpt-5.2": (1.75, 14.00, 0.175),
    "openai/gpt-4.1": (2.00, 8.00, 0.50),
    "openai/gpt-5.4-mini": (0.75, 4.50, 0.075),
    "openai/gpt-5.5": (5.00, 30.00, 0.50),
    "anthropic/claude-opus-5.5": (4.00, 20.00, 0.20),
    "anthropic/claude-sonnet-4.5": (3.00, 15.00, 0.30),
}


class BudgetExceededError(RuntimeError):
    """Raised when cumulative actual OpenRouter USD spend reaches the auto-pause threshold."""


class SpendTracker:
    def __init__(
        self,
        pause_usd: float = 75.0,
        hard_usd: float = 85.0,
        or_concurrency: int = 12,
        agent_concurrency: int = 6,
        initial_or_usd: float = 0.0,
    ):
        self.pause_usd = float(pause_usd)
        self.hard_usd = float(hard_usd)
        self._lock = threading.Lock()
        self._or_sem = threading.Semaphore(max(1, int(or_concurrency)))
        self._agent_sem = threading.Semaphore(max(1, int(agent_concurrency)))
        self.total_or_usd = float(initial_or_usd)
        self.total_custom_equiv_usd = 0.0
        self.by_model_or_usd: Dict[str, float] = {}
        self.by_role_or_usd: Dict[str, float] = {}
        self.by_role_equiv_usd: Dict[str, float] = {}
        self.or_calls = 0
        self.custom_calls = 0

    def check_budget(self) -> None:
        with self._lock:
            if self.total_or_usd >= self.pause_usd:
                raise BudgetExceededError(
                    f"Actual OpenRouter spend ${self.total_or_usd:.4f} reached auto-pause cap "
                    f"${self.pause_usd:.2f} (hard ${self.hard_usd:.2f})"
                )

    def add_openrouter(self, model: str, role: str, cost_usd: float) -> float:
        with self._lock:
            self.total_or_usd += float(cost_usd)
            self.by_model_or_usd[model] = self.by_model_or_usd.get(model, 0.0) + float(cost_usd)
            self.by_role_or_usd[role] = self.by_role_or_usd.get(role, 0.0) + float(cost_usd)
            self.or_calls += 1
            return self.total_or_usd

    def add_custom_endpoint(self, role: str, equiv_usd: float) -> None:
        with self._lock:
            self.total_custom_equiv_usd += float(equiv_usd)
            self.by_role_equiv_usd[role] = self.by_role_equiv_usd.get(role, 0.0) + float(equiv_usd)
            self.custom_calls += 1

    def snapshot(self) -> Dict[str, Any]:
        with self._lock:
            return {
                "actual_openrouter_usd": round(self.total_or_usd, 6),
                "custom_endpoint_equiv_agent_usd": round(self.total_custom_equiv_usd, 6),
                "by_model_or_usd": {k: round(v, 6) for k, v in sorted(self.by_model_or_usd.items())},
                "by_role_or_usd": {k: round(v, 6) for k, v in sorted(self.by_role_or_usd.items())},
                "by_role_equiv_usd": {k: round(v, 6) for k, v in sorted(self.by_role_equiv_usd.items())},
                "or_calls": self.or_calls,
                "custom_calls": self.custom_calls,
            }


_TRACKER = SpendTracker()
_OR_KEY_CACHE: Optional[str] = None
_AGENT_KEY_CACHE: Optional[str] = None


def configure_router(
    *,
    pause_usd: float = 75.0,
    hard_usd: float = 85.0,
    or_concurrency: int = 12,
    agent_concurrency: int = 6,
    initial_or_usd: float = 0.0,
) -> SpendTracker:
    global _TRACKER
    _TRACKER = SpendTracker(
        pause_usd=pause_usd,
        hard_usd=hard_usd,
        or_concurrency=or_concurrency,
        agent_concurrency=agent_concurrency,
        initial_or_usd=initial_or_usd,
    )
    return _TRACKER


def get_tracker() -> SpendTracker:
    return _TRACKER


def _resolve_secret(env_var: str, path_env_var: str, label: str) -> str:
    direct = os.environ.get(env_var, "").strip()
    if direct:
        return direct
    key_path_raw = os.environ.get(path_env_var, "").strip()
    if key_path_raw:
        key_path = Path(key_path_raw)
        if not key_path.exists():
            raise RuntimeError(f"{label} key file missing: {key_path}")
        val = key_path.read_text(encoding="utf-8").strip()
        if not val:
            raise RuntimeError(f"{label} key file empty: {key_path}")
        return val
    raise RuntimeError(f"Missing {label} API key: set {env_var} or {path_env_var}")


def _get_or_key() -> str:
    global _OR_KEY_CACHE
    if _OR_KEY_CACHE is None:
        _OR_KEY_CACHE = _resolve_secret(
            "OPENROUTER_API_KEY", "OMEGA_OPENROUTER_KEY_PATH", "OpenRouter"
        )
    return _OR_KEY_CACHE


def _get_agent_endpoint_url() -> Optional[str]:
    base = os.environ.get("OMEGA_AGENT_BASE_URL", "").strip()
    if not base:
        return None
    if base.endswith("/chat/completions"):
        return base
    return f"{base.rstrip('/')}/chat/completions"


def _get_agent_key() -> str:
    global _AGENT_KEY_CACHE
    if _AGENT_KEY_CACHE is None:
        _AGENT_KEY_CACHE = _resolve_secret(
            "OMEGA_AGENT_API_KEY", "OMEGA_AGENT_KEY_PATH", "agent endpoint"
        )
    return _AGENT_KEY_CACHE


def _estimate_cost(model: str, pt: int, ct: int, ca: int = 0) -> float:
    pin, pout, pcache = FALLBACK_PRICES.get(model, (1.0, 5.0, 0.1))
    uncached = max(0, pt - ca)
    return (uncached * pin + ca * pcache + ct * pout) / 1_000_000.0


def chat_completion(
    *,
    model: str,
    messages: List[Dict[str, Any]],
    role: str = "agent",
    tools: Optional[List[Dict[str, Any]]] = None,
    tool_choice: Optional[Any] = None,
    temperature: float = 0.0,
    max_tokens: int = 8192,
    reasoning_effort: Optional[str] = None,
    response_format: Optional[Dict[str, Any]] = None,
    seed: Optional[int] = None,
    timeout: float = 240.0,
) -> Dict[str, Any]:
    _TRACKER.check_budget()

    custom_agent_url = _get_agent_endpoint_url()
    use_custom_agent = (
        custom_agent_url is not None
        and role not in ("userSim", "nlJudge", "commJudge")
        and not model.startswith("openai/")
    )

    if use_custom_agent:
        return _call_custom_endpoint(
            endpoint_url=custom_agent_url,
            model=model,
            messages=messages,
            role=role,
            tools=tools,
            tool_choice=tool_choice,
            temperature=temperature,
            max_tokens=max_tokens,
            reasoning_effort=reasoning_effort,
            response_format=response_format,
            seed=seed,
            timeout=timeout,
        )

    return _call_openrouter(
        model=model,
        messages=messages,
        role=role,
        tools=tools,
        tool_choice=tool_choice,
        temperature=temperature,
        max_tokens=max_tokens,
        reasoning_effort=reasoning_effort,
        response_format=response_format,
        seed=seed,
        timeout=timeout,
    )


def _call_openrouter(
    *,
    model: str,
    messages: List[Dict[str, Any]],
    role: str,
    tools: Optional[List[Dict[str, Any]]],
    tool_choice: Optional[Any],
    temperature: float,
    max_tokens: int,
    reasoning_effort: Optional[str],
    response_format: Optional[Dict[str, Any]],
    seed: Optional[int],
    timeout: float,
) -> Dict[str, Any]:
    payload: Dict[str, Any] = {
        "model": model,
        "messages": messages,
        "temperature": temperature,
        "max_tokens": max_tokens,
        "usage": {"include": True},
    }
    if tools:
        payload["tools"] = tools
        if tool_choice is not None:
            payload["tool_choice"] = tool_choice
    if response_format is not None:
        payload["response_format"] = response_format
    if seed is not None:
        payload["seed"] = int(seed)
    if reasoning_effort and reasoning_effort not in ("none", "off"):
        if model.startswith("openai/gpt-5") or model.startswith("anthropic/"):
            payload["reasoning"] = {"effort": str(reasoning_effort)}

    data = json.dumps(payload).encode("utf-8")
    headers = {
        "Authorization": f"Bearer {_get_or_key()}",
        "Content-Type": "application/json",
        "HTTP-Referer": "https://github.com/future-agi/omega",
        "X-Title": "omega-tau2-bench",
    }

    retries_429 = retries_5xx = retries_net = 0
    last_err: Optional[Exception] = None

    for attempt in range(7):
        _TRACKER.check_budget()
        with _TRACKER._or_sem:
            try:
                req = urllib.request.Request(OPENROUTER_URL, data=data, headers=headers)
                with urllib.request.urlopen(req, timeout=timeout) as resp:
                    body = json.loads(resp.read().decode("utf-8"))
                choices = body.get("choices") or []
                if not choices:
                    raise RuntimeError(f"Empty choices from OpenRouter: {str(body)[:300]}")
                msg = choices[0].get("message") or {}
                usage = body.get("usage") or {}
                pt = int(usage.get("prompt_tokens") or 0)
                ct = int(usage.get("completion_tokens") or 0)
                rt = int((usage.get("completion_tokens_details") or {}).get("reasoning_tokens") or 0)
                ca = int((usage.get("prompt_tokens_details") or {}).get("cached_tokens") or 0)
                cost = usage.get("cost")
                if cost is None:
                    cost_usd = _estimate_cost(model, pt, ct, ca)
                else:
                    cost_usd = float(cost)
                _TRACKER.add_openrouter(model, role, cost_usd)
                return {
                    "message": msg,
                    "served_model": str(body.get("model") or model),
                    "prompt_tokens": pt,
                    "completion_tokens": ct,
                    "reasoning_tokens": rt,
                    "cached_tokens": ca,
                    "cost_usd": cost_usd,
                    "actual_or_usd": cost_usd,
                    "retries_429": retries_429,
                    "retries_5xx": retries_5xx,
                    "retries_net": retries_net,
                }
            except urllib.error.HTTPError as e:
                code = e.code
                err_body = ""
                try:
                    err_body = e.read().decode("utf-8", errors="ignore")[:300]
                except Exception:
                    pass
                last_err = RuntimeError(f"OpenRouter HTTP {code} for {model}: {err_body}")
                if code == 429:
                    retries_429 += 1
                    time.sleep(min(40.0, 2.0 * (2 ** attempt)))
                    continue
                if code >= 500 or code == 408:
                    retries_5xx += 1
                    time.sleep(min(30.0, 1.5 * (2 ** attempt)))
                    continue
                raise last_err
            except Exception as e:
                last_err = e
                retries_net += 1
                time.sleep(min(20.0, 1.5 * (2 ** attempt)))
                continue

    raise RuntimeError(f"OpenRouter failed after retries ({model}): {last_err}")


def _call_custom_endpoint(
    *,
    endpoint_url: str,
    model: str,
    messages: List[Dict[str, Any]],
    role: str,
    tools: Optional[List[Dict[str, Any]]],
    tool_choice: Optional[Any],
    temperature: float,
    max_tokens: int,
    reasoning_effort: Optional[str],
    response_format: Optional[Dict[str, Any]],
    seed: Optional[int],
    timeout: float,
) -> Dict[str, Any]:
    payload: Dict[str, Any] = {
        "model": model,
        "messages": messages,
        "temperature": temperature,
        "max_tokens": max_tokens,
    }
    if tools:
        payload["tools"] = tools
        if tool_choice is not None:
            payload["tool_choice"] = tool_choice
    if response_format is not None:
        payload["response_format"] = response_format
    if seed is not None:
        payload["seed"] = int(seed)
    if reasoning_effort and reasoning_effort not in ("none", "off"):
        payload["reasoning_effort"] = str(reasoning_effort)

    data = json.dumps(payload).encode("utf-8")
    headers = {
        "Authorization": f"Bearer {_get_agent_key()}",
        "Content-Type": "application/json",
    }

    retries_429 = retries_5xx = retries_net = 0
    last_err: Optional[Exception] = None

    for attempt in range(8):
        _TRACKER.check_budget()
        with _TRACKER._agent_sem:
            try:
                req = urllib.request.Request(endpoint_url, data=data, headers=headers)
                with urllib.request.urlopen(req, timeout=timeout) as resp:
                    body = json.loads(resp.read().decode("utf-8"))
                choices = body.get("choices") or []
                if not choices:
                    raise RuntimeError(f"Empty choices from agent endpoint: {str(body)[:300]}")
                msg = choices[0].get("message") or {}
                usage = body.get("usage") or {}
                pt = int(usage.get("prompt_tokens") or 0)
                ct = int(usage.get("completion_tokens") or 0)
                rt = int((usage.get("completion_tokens_details") or {}).get("reasoning_tokens") or 0)
                ca = int((usage.get("prompt_tokens_details") or {}).get("cached_tokens") or 0)
                equiv_usd = _estimate_cost(model, pt, ct, ca)
                _TRACKER.add_custom_endpoint(role, equiv_usd)
                return {
                    "message": msg,
                    "served_model": str(body.get("model") or model),
                    "prompt_tokens": pt,
                    "completion_tokens": ct,
                    "reasoning_tokens": rt,
                    "cached_tokens": ca,
                    "cost_usd": equiv_usd,
                    "actual_or_usd": 0.0,
                    "retries_429": retries_429,
                    "retries_5xx": retries_5xx,
                    "retries_net": retries_net,
                }
            except urllib.error.HTTPError as e:
                code = e.code
                err_body = ""
                try:
                    err_body = e.read().decode("utf-8", errors="ignore")[:300]
                except Exception:
                    pass
                last_err = RuntimeError(f"Agent endpoint HTTP {code} for {model}: {err_body}")
                if code == 429:
                    retries_429 += 1
                    time.sleep(min(45.0, 2.5 * (2 ** attempt)))
                    continue
                if code >= 500 or code == 408:
                    retries_5xx += 1
                    time.sleep(min(30.0, 2.0 * (2 ** attempt)))
                    continue
                raise last_err
            except Exception as e:
                last_err = e
                retries_net += 1
                time.sleep(min(25.0, 2.0 * (2 ** attempt)))
                continue

    raise RuntimeError(f"Agent endpoint failed after retries ({model}): {last_err}")
