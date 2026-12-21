"""Ubiquitous Omega Fleet client (sync and async) over stdlib HTTP/SSE.

Supports Omega Console (/os/*), Workspace (/workspace/*), and Core Agent Server
(/studio/v1/*) with zero third-party runtime dependencies.
"""
from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
import hashlib
import hmac
from http.client import HTTPException
import json
import math
import os
import re
import struct
import time
from typing import Any, AsyncIterator, Dict, Iterator, List, Mapping, Optional, Sequence, Tuple, Union
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
import uuid

_DEFAULT_URL = "http://127.0.0.1:8787"
_DEFAULT_TIMEOUT = 45.0
_DEFAULT_MAX_RETRIES = 2
_DEFAULT_RETRY_BASE_DELAY = 0.1
_MAX_RETRY_DELAY = 5.0
_DEFAULT_POLL_INTERVAL = 0.15

_RETRYABLE_STATUSES = frozenset({429, 502, 503, 504})
_FALLBACK_STATUSES = frozenset({404, 405, 501})
_ROUTE_NOT_IN_MANIFEST_CODE = "route_not_in_manifest"
_SETTLED_STATUSES = frozenset({
    "succeeded",
    "completed",
    "done",
    "failed",
    "error",
    "canceled",
    "cancelled",
    "stopped",
    "waiting_approval",
    "awaiting_approval",
    "waiting",
    "interrupted",
    "paused",
})
_TERMINAL_STREAM_EVENTS = frozenset({
    "done",
    "completed",
    "succeeded",
    "failed",
    "error",
    "canceled",
    "cancelled",
    "stopped",
    "end",
    "run.completed",
    "run.succeeded",
    "run.failed",
    "run.canceled",
    "run.cancelled",
    "conversation.done",
    "conversation.error",
    "studio.end",
    "studio.error",
})
_HEX_RE = re.compile(r"^[0-9a-fA-F]+$")
_MISSING = object()
_END = object()


# ── Exceptions ─────────────────────────────────────────────────────────────────


class FleetError(Exception):
    """Typed error raised by FleetClient / AsyncFleetClient with secret redaction."""

    def __init__(
        self,
        status: Optional[int],
        code: str,
        message: str,
        details: Optional[Dict[str, Any]] = None,
        *,
        path: Optional[str] = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.details = details
        self.path = path


class FleetAuthError(FleetError):
    """Raised on HTTP 401 / 403 authentication or authorization failures."""


class FleetNotFoundError(FleetError):
    """Raised on HTTP 404 resource-not-found responses."""


class FleetConflictError(FleetError):
    """Raised on HTTP 409 conflict / optimistic-concurrency failures."""


class FleetBudgetError(FleetError):
    """Raised on HTTP 402 budget or cost-cap exceeded failures."""


class FleetValidationError(FleetError):
    """Raised on HTTP 400 / 422 validation failures."""


class FleetRateLimitError(FleetError):
    """Raised on HTTP 429 rate-limit failures after retries are exhausted."""


class FleetServerError(FleetError):
    """Raised on HTTP 5xx server failures after retries are exhausted."""


def _is_fallback_error(err: FleetError) -> bool:
    if err.status in _FALLBACK_STATUSES:
        return True
    return err.status == 403 and err.code == _ROUTE_NOT_IN_MANIFEST_CODE


def _error_class_for_status(status: Optional[int]) -> type[FleetError]:
    if status in (401, 403):
        return FleetAuthError
    if status == 402:
        return FleetBudgetError
    if status == 404:
        return FleetNotFoundError
    if status == 409:
        return FleetConflictError
    if status in (400, 422):
        return FleetValidationError
    if status == 429:
        return FleetRateLimitError
    if status is not None and status >= 500:
        return FleetServerError
    return FleetError


def _default_code_for_status(status: Optional[int]) -> str:
    if status == 401:
        return "unauthorized"
    if status == 402:
        return "budget_exceeded"
    if status == 403:
        return "forbidden"
    if status == 404:
        return "not_found"
    if status == 409:
        return "conflict"
    if status in (400, 422):
        return "validation_error"
    if status == 429:
        return "rate_limited"
    if status is not None and status >= 500:
        return "server_error"
    return "invalid_request"


# ── Dataclass Models (stdlib-only, .to_dict() / .from_dict()) ──────────────────


def _first_str(data: Mapping[str, Any], keys: Sequence[str]) -> Optional[str]:
    for key in keys:
        val = data.get(key)
        if isinstance(val, str) and val:
            return val
    return None


def _opt_float(value: Any) -> Optional[float]:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)) and math.isfinite(value):
        return float(value)
    return None


def _opt_int(value: Any) -> Optional[int]:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    return None


def _as_dict(value: Any) -> Dict[str, Any]:
    return dict(value) if isinstance(value, Mapping) else {}


def _unwrap_dict(value: Any, keys: Sequence[str]) -> Dict[str, Any]:
    if not isinstance(value, Mapping):
        return {}
    for key in keys:
        candidate = value.get(key)
        if isinstance(candidate, Mapping):
            return dict(candidate)
    return dict(value)


def _extract_list(value: Any, keys: Sequence[str]) -> List[Dict[str, Any]]:
    if isinstance(value, list):
        return [dict(item) for item in value if isinstance(item, Mapping)]
    if isinstance(value, Mapping):
        for key in keys:
            candidate = value.get(key)
            if isinstance(candidate, list):
                return [dict(item) for item in candidate if isinstance(item, Mapping)]
    return []


@dataclass(frozen=True)
class FleetAgent:
    id: str
    name: str
    status: str = "ready"
    slug: Optional[str] = None
    role: Optional[str] = None
    purpose: Optional[str] = None
    responsibilities: Optional[List[str]] = None
    model_id: Optional[str] = None
    markdown: Optional[str] = None
    version: Optional[Union[int, str]] = None
    surface: Optional[str] = None
    created_at: Optional[str] = None
    updated_at: Optional[str] = None
    raw: Dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_dict(cls, data: Mapping[str, Any], *, surface: Optional[str] = None, fallback_name: Optional[str] = None) -> "FleetAgent":
        obj = _as_dict(data)
        name = _first_str(obj, ("name", "slug", "label", "id")) or fallback_name or "unknown"
        agent_id = _first_str(obj, ("id", "agentId", "name", "slug")) or name
        raw_resp = obj.get("responsibilities")
        responsibilities = [str(x) for x in raw_resp if isinstance(x, str)] if isinstance(raw_resp, list) else None
        ver = obj.get("version")
        version = ver if isinstance(ver, (int, str)) and not isinstance(ver, bool) else None
        return cls(
            id=agent_id,
            name=name,
            status=_first_str(obj, ("status", "state", "deploymentStatus")) or "ready",
            slug=_first_str(obj, ("slug",)),
            role=_first_str(obj, ("role",)),
            purpose=_first_str(obj, ("purpose", "description")),
            responsibilities=responsibilities,
            model_id=_first_str(obj, ("modelId", "model")),
            markdown=obj.get("markdown") if isinstance(obj.get("markdown"), str) else None,
            version=version,
            surface=surface,
            created_at=_first_str(obj, ("createdAt", "created_at")),
            updated_at=_first_str(obj, ("updatedAt", "updated_at")),
            raw=obj,
        )

    def to_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {"id": self.id, "name": self.name, "status": self.status}
        for attr, key in (
            ("slug", "slug"),
            ("role", "role"),
            ("purpose", "purpose"),
            ("responsibilities", "responsibilities"),
            ("model_id", "modelId"),
            ("markdown", "markdown"),
            ("version", "version"),
            ("surface", "surface"),
            ("created_at", "createdAt"),
            ("updated_at", "updatedAt"),
        ):
            val = getattr(self, attr)
            if val is not None:
                out[key] = val
        return out


@dataclass(frozen=True)
class FleetRunMessage:
    id: str
    role: Optional[str] = None
    content: Any = None
    step: Optional[int] = None
    created_at: Optional[str] = None
    raw: Dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_dict(cls, data: Mapping[str, Any], index: int = 0) -> "FleetRunMessage":
        obj = _as_dict(data)
        return cls(
            id=_first_str(obj, ("id", "messageId")) or f"msg_{index + 1}",
            role=_first_str(obj, ("role",)),
            content=obj.get("content"),
            step=_opt_int(obj.get("step")),
            created_at=_first_str(obj, ("createdAt", "created_at")),
            raw=obj,
        )

    def to_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {"id": self.id}
        if self.role is not None:
            out["role"] = self.role
        if self.content is not None:
            out["content"] = self.content
        if self.step is not None:
            out["step"] = self.step
        if self.created_at is not None:
            out["createdAt"] = self.created_at
        return out


@dataclass(frozen=True)
class FleetRun:
    id: str
    status: str = "running"
    agent: Optional[str] = None
    agent_id: Optional[str] = None
    phase: Optional[str] = None
    title: Optional[str] = None
    output: Any = None
    error: Any = None
    cost_usd: Optional[float] = None
    tokens: Optional[int] = None
    messages: Optional[List[FleetRunMessage]] = None
    steps: Optional[List[Dict[str, Any]]] = None
    checkpoints: Optional[List[Dict[str, Any]]] = None
    surface: Optional[str] = None
    created_at: Optional[str] = None
    updated_at: Optional[str] = None
    raw: Dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_dict(
        cls,
        data: Mapping[str, Any],
        *,
        surface: Optional[str] = None,
        fallback_agent: Optional[str] = None,
        fallback_id: Optional[str] = None,
    ) -> "FleetRun":
        obj = _as_dict(data)
        raw_msgs = obj.get("messages")
        messages = (
            [FleetRunMessage.from_dict(m, idx) for idx, m in enumerate(raw_msgs) if isinstance(m, Mapping)]
            if isinstance(raw_msgs, list)
            else None
        )
        raw_steps = obj.get("steps")
        steps = [dict(s) for s in raw_steps if isinstance(s, Mapping)] if isinstance(raw_steps, list) else None
        raw_cps = obj.get("checkpoints")
        checkpoints = [dict(c) for c in raw_cps if isinstance(c, Mapping)] if isinstance(raw_cps, list) else None
        output = obj.get("output") if "output" in obj else obj.get("result")
        return cls(
            id=_first_str(obj, ("id", "runId", "run_id", "conversationId")) or fallback_id or "",
            status=_first_str(obj, ("status", "state")) or "running",
            agent=_first_str(obj, ("agent", "agentName", "entryId", "entry")) or fallback_agent,
            agent_id=_first_str(obj, ("agentId", "agent_id")),
            phase=_first_str(obj, ("phase",)),
            title=_first_str(obj, ("title",)),
            output=output,
            error=obj.get("error"),
            cost_usd=_opt_float(obj.get("costUsd")),
            tokens=_opt_int(obj.get("tokens")),
            messages=messages,
            steps=steps,
            checkpoints=checkpoints,
            surface=surface,
            created_at=_first_str(obj, ("createdAt", "created_at")),
            updated_at=_first_str(obj, ("updatedAt", "updated_at")),
            raw=obj,
        )

    def to_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {"id": self.id, "status": self.status}
        if self.agent is not None:
            out["agent"] = self.agent
        if self.agent_id is not None:
            out["agentId"] = self.agent_id
        if self.phase is not None:
            out["phase"] = self.phase
        if self.title is not None:
            out["title"] = self.title
        if self.output is not None:
            out["output"] = self.output
        if self.error is not None:
            out["error"] = self.error
        if self.cost_usd is not None:
            out["costUsd"] = self.cost_usd
        if self.tokens is not None:
            out["tokens"] = self.tokens
        if self.messages is not None:
            out["messages"] = [m.to_dict() for m in self.messages]
        if self.surface is not None:
            out["surface"] = self.surface
        if self.created_at is not None:
            out["createdAt"] = self.created_at
        if self.updated_at is not None:
            out["updatedAt"] = self.updated_at
        return out


@dataclass(frozen=True)
class FleetStreamEvent:
    event: str
    type: str
    run_id: str
    data: Any
    id: Optional[str] = None
    agent: Optional[str] = None
    text: Optional[str] = None
    status: Optional[str] = None
    terminal: bool = False
    timestamp: Optional[str] = None

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> "FleetStreamEvent":
        obj = _as_dict(data)
        return cls(
            event=_first_str(obj, ("event",)) or "message",
            type=_first_str(obj, ("type", "event")) or "message",
            run_id=_first_str(obj, ("runId", "run_id")) or "",
            data=obj.get("data"),
            id=_first_str(obj, ("id",)),
            agent=_first_str(obj, ("agent",)),
            text=_first_str(obj, ("text",)),
            status=_first_str(obj, ("status",)),
            terminal=bool(obj.get("terminal", False)),
            timestamp=_first_str(obj, ("timestamp", "at")),
        )

    def to_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {
            "event": self.event,
            "type": self.type,
            "runId": self.run_id,
            "data": self.data,
            "terminal": self.terminal,
        }
        if self.id is not None:
            out["id"] = self.id
        if self.agent is not None:
            out["agent"] = self.agent
        if self.text is not None:
            out["text"] = self.text
        if self.status is not None:
            out["status"] = self.status
        if self.timestamp is not None:
            out["timestamp"] = self.timestamp
        return out


@dataclass(frozen=True)
class FleetLogEntry:
    type: str
    data: Any
    id: Optional[str] = None
    seq: Optional[int] = None
    level: Optional[str] = None
    message: Optional[str] = None
    timestamp: Optional[str] = None
    raw: Dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> "FleetLogEntry":
        obj = _as_dict(data)
        return cls(
            id=_first_str(obj, ("id", "eventId")),
            seq=_opt_int(obj.get("seq")),
            type=_first_str(obj, ("type", "kind", "event")) or "log",
            level=_first_str(obj, ("level", "severity")),
            message=_first_str(obj, ("message", "summary", "text", "content")),
            timestamp=_first_str(obj, ("timestamp", "at", "createdAt", "created_at")),
            data=obj.get("data", obj),
            raw=obj,
        )

    def to_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {"type": self.type, "data": self.data}
        if self.id is not None:
            out["id"] = self.id
        if self.seq is not None:
            out["seq"] = self.seq
        if self.level is not None:
            out["level"] = self.level
        if self.message is not None:
            out["message"] = self.message
        if self.timestamp is not None:
            out["timestamp"] = self.timestamp
        return out


@dataclass(frozen=True)
class FleetForkResult:
    run_id: str
    source_run_id: str
    conversation_id: Optional[str] = None
    up_to_message_id: Optional[str] = None
    checkpoint_id: Optional[str] = None
    status: Optional[str] = None
    run: Optional[FleetRun] = None
    raw: Dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_dict(
        cls,
        data: Mapping[str, Any],
        *,
        source_run_id: str = "",
        up_to_message_id: Optional[str] = None,
        checkpoint_id: Optional[str] = None,
    ) -> "FleetForkResult":
        obj = _as_dict(data)
        inner = _unwrap_dict(obj, ("conversation", "run", "data"))
        run_id = _first_str(inner, ("id", "runId", "conversationId")) or _first_str(obj, ("runId", "id", "conversationId")) or ""
        surface = "studio" if checkpoint_id is not None else "workspace"
        return cls(
            run_id=run_id,
            source_run_id=source_run_id,
            conversation_id=run_id if surface == "workspace" else None,
            up_to_message_id=up_to_message_id,
            checkpoint_id=checkpoint_id,
            status=_first_str(inner, ("status",)),
            run=FleetRun.from_dict(inner, surface=surface, fallback_id=run_id),
            raw=obj,
        )

    def to_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {"runId": self.run_id, "sourceRunId": self.source_run_id}
        if self.conversation_id is not None:
            out["conversationId"] = self.conversation_id
        if self.up_to_message_id is not None:
            out["upToMessageId"] = self.up_to_message_id
        if self.checkpoint_id is not None:
            out["checkpointId"] = self.checkpoint_id
        if self.status is not None:
            out["status"] = self.status
        return out


@dataclass(frozen=True)
class FleetApproval:
    id: str
    status: str = "pending"
    run_id: Optional[str] = None
    conversation_id: Optional[str] = None
    agent_id: Optional[str] = None
    tool: Optional[str] = None
    title: Optional[str] = None
    reason: Optional[str] = None
    arguments: Optional[Dict[str, Any]] = None
    requested_at: Optional[str] = None
    decided_at: Optional[str] = None
    raw: Dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> "FleetApproval":
        obj = _as_dict(data)
        args = obj.get("arguments")
        return cls(
            id=_first_str(obj, ("id", "approvalId")) or "",
            status=_first_str(obj, ("status", "state")) or "pending",
            run_id=_first_str(obj, ("runId", "run_id")),
            conversation_id=_first_str(obj, ("conversationId", "conversation_id")),
            agent_id=_first_str(obj, ("agentId", "agent")),
            tool=_first_str(obj, ("tool", "toolName")),
            title=_first_str(obj, ("title", "summary")),
            reason=_first_str(obj, ("reason",)),
            arguments=dict(args) if isinstance(args, Mapping) else None,
            requested_at=_first_str(obj, ("requestedAt", "createdAt")),
            decided_at=_first_str(obj, ("decidedAt", "resolvedAt")),
            raw=obj,
        )

    def to_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {"id": self.id, "status": self.status}
        for attr, key in (
            ("run_id", "runId"),
            ("conversation_id", "conversationId"),
            ("agent_id", "agentId"),
            ("tool", "tool"),
            ("title", "title"),
            ("reason", "reason"),
            ("arguments", "arguments"),
            ("requested_at", "requestedAt"),
            ("decided_at", "decidedAt"),
        ):
            val = getattr(self, attr)
            if val is not None:
                out[key] = val
        return out


@dataclass(frozen=True)
class FleetApprovalDecision:
    approval_id: str
    decision: str
    status: Optional[str] = None
    duplicate: Optional[bool] = None
    at: Optional[str] = None
    reason: Optional[str] = None
    raw: Dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_dict(
        cls,
        data: Mapping[str, Any],
        *,
        approval_id: str = "",
        decision: str = "approve",
        reason: Optional[str] = None,
    ) -> "FleetApprovalDecision":
        obj = _as_dict(data)
        dec = obj.get("decision") if obj.get("decision") in ("approve", "deny", "respond") else decision
        dup = obj.get("duplicate") if isinstance(obj.get("duplicate"), bool) else None
        return cls(
            approval_id=_first_str(obj, ("approvalId", "id")) or approval_id,
            decision=str(dec),
            status=_first_str(obj, ("status",)),
            duplicate=dup,
            at=_first_str(obj, ("at", "decidedAt")),
            reason=reason if reason is not None else _first_str(obj, ("reason",)),
            raw=obj,
        )

    def to_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {"approvalId": self.approval_id, "decision": self.decision}
        if self.status is not None:
            out["status"] = self.status
        if self.duplicate is not None:
            out["duplicate"] = self.duplicate
        if self.at is not None:
            out["at"] = self.at
        if self.reason is not None:
            out["reason"] = self.reason
        return out


@dataclass(frozen=True)
class FleetControlResult:
    target: str
    target_kind: str
    action: str
    status: Optional[str] = None
    raw: Dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_dict(cls, data: Mapping[str, Any], *, target: str, target_kind: str, action: str) -> "FleetControlResult":
        obj = _as_dict(data)
        return cls(
            target=target,
            target_kind=target_kind,
            action=action,
            status=_first_str(obj, ("status",)),
            raw=obj,
        )

    def to_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {"target": self.target, "targetKind": self.target_kind, "action": self.action}
        if self.status is not None:
            out["status"] = self.status
        return out


@dataclass(frozen=True)
class FleetTrigger:
    id: str
    agent_id: Optional[str] = None
    name: Optional[str] = None
    url: Optional[str] = None
    secret: Optional[str] = None
    enabled: Optional[bool] = None
    created_at: Optional[str] = None
    updated_at: Optional[str] = None
    raw: Dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_dict(cls, data: Mapping[str, Any], *, fallback_id: Optional[str] = None) -> "FleetTrigger":
        obj = _as_dict(data)
        return cls(
            id=_first_str(obj, ("id", "triggerId")) or fallback_id or "",
            agent_id=_first_str(obj, ("agentId", "agent")),
            name=_first_str(obj, ("name",)),
            url=_first_str(obj, ("url", "webhookUrl")),
            secret=_first_str(obj, ("secret", "signingSecret")),
            enabled=obj.get("enabled") if isinstance(obj.get("enabled"), bool) else None,
            created_at=_first_str(obj, ("createdAt",)),
            updated_at=_first_str(obj, ("updatedAt",)),
            raw=obj,
        )

    def to_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {"id": self.id}
        for attr, key in (
            ("agent_id", "agentId"),
            ("name", "name"),
            ("url", "url"),
            ("enabled", "enabled"),
            ("created_at", "createdAt"),
            ("updated_at", "updatedAt"),
        ):
            val = getattr(self, attr)
            if val is not None:
                out[key] = val
        return out


@dataclass(frozen=True)
class FleetTriggerReceipt:
    trigger_id: str
    status: str = "accepted"
    id: Optional[str] = None
    event_id: Optional[str] = None
    run_id: Optional[str] = None
    conversation_id: Optional[str] = None
    duplicate: Optional[bool] = None
    received_at: Optional[str] = None
    raw: Dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_dict(cls, data: Mapping[str, Any], *, trigger_id: str = "", fallback_event_id: Optional[str] = None) -> "FleetTriggerReceipt":
        obj = _as_dict(data)
        return cls(
            id=_first_str(obj, ("id", "receiptId")),
            trigger_id=_first_str(obj, ("triggerId",)) or trigger_id,
            event_id=_first_str(obj, ("eventId",)) or fallback_event_id,
            run_id=_first_str(obj, ("runId", "run_id")),
            conversation_id=_first_str(obj, ("conversationId",)),
            status=_first_str(obj, ("status",)) or "accepted",
            duplicate=obj.get("duplicate") if isinstance(obj.get("duplicate"), bool) else None,
            received_at=_first_str(obj, ("receivedAt", "createdAt", "at")),
            raw=obj,
        )

    def to_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {"triggerId": self.trigger_id, "status": self.status}
        for attr, key in (
            ("id", "id"),
            ("event_id", "eventId"),
            ("run_id", "runId"),
            ("conversation_id", "conversationId"),
            ("duplicate", "duplicate"),
            ("received_at", "receivedAt"),
        ):
            val = getattr(self, attr)
            if val is not None:
                out[key] = val
        return out


@dataclass(frozen=True)
class FleetTriggerRotateResult:
    id: str
    secret: Optional[str] = None
    rotated_at: Optional[str] = None
    grace_expires_at: Optional[str] = None
    raw: Dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_dict(cls, data: Mapping[str, Any], *, fallback_id: str = "") -> "FleetTriggerRotateResult":
        obj = _as_dict(data)
        return cls(
            id=_first_str(obj, ("id", "triggerId")) or fallback_id,
            secret=_first_str(obj, ("secret", "signingSecret")),
            rotated_at=_first_str(obj, ("rotatedAt", "updatedAt")),
            grace_expires_at=_first_str(obj, ("graceExpiresAt", "previousSecretExpiresAt")),
            raw=obj,
        )

    def to_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {"id": self.id}
        if self.rotated_at is not None:
            out["rotatedAt"] = self.rotated_at
        if self.grace_expires_at is not None:
            out["graceExpiresAt"] = self.grace_expires_at
        return out


@dataclass(frozen=True)
class FleetScheduleRun:
    id: str
    schedule_id: str
    status: str = "fired"
    fired_at: Optional[str] = None
    conversation_id: Optional[str] = None
    run_id: Optional[str] = None
    raw: Dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_dict(cls, data: Mapping[str, Any], *, schedule_id: str = "") -> "FleetScheduleRun":
        obj = _as_dict(data)
        return cls(
            id=_first_str(obj, ("id", "runId")) or "",
            schedule_id=_first_str(obj, ("scheduleId",)) or schedule_id,
            status=_first_str(obj, ("status",)) or "fired",
            fired_at=_first_str(obj, ("firedAt", "createdAt")),
            conversation_id=_first_str(obj, ("conversationId",)),
            run_id=_first_str(obj, ("runId", "id")),
            raw=obj,
        )

    def to_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {"id": self.id, "scheduleId": self.schedule_id, "status": self.status}
        if self.fired_at is not None:
            out["firedAt"] = self.fired_at
        if self.conversation_id is not None:
            out["conversationId"] = self.conversation_id
        if self.run_id is not None:
            out["runId"] = self.run_id
        return out


@dataclass(frozen=True)
class FleetSchedule:
    id: str
    enabled: bool = True
    title: Optional[str] = None
    prompt: Optional[str] = None
    agent_id: Optional[str] = None
    cadence: Any = None
    next_run_at: Optional[str] = None
    last_run_at: Optional[str] = None
    last_run_status: Optional[str] = None
    run_count: Optional[int] = None
    runs: Optional[List[FleetScheduleRun]] = None
    created_at: Optional[str] = None
    updated_at: Optional[str] = None
    raw: Dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_dict(
        cls,
        data: Mapping[str, Any],
        *,
        fallback_id: Optional[str] = None,
        runs: Optional[List[FleetScheduleRun]] = None,
    ) -> "FleetSchedule":
        obj = _as_dict(data)
        if isinstance(obj.get("enabled"), bool):
            enabled = obj["enabled"]
        elif isinstance(obj.get("paused"), bool):
            enabled = not obj["paused"]
        else:
            enabled = True
        return cls(
            id=_first_str(obj, ("id", "scheduleId", "cronId")) or fallback_id or "",
            enabled=enabled,
            title=_first_str(obj, ("title", "name")),
            prompt=_first_str(obj, ("prompt",)),
            agent_id=_first_str(obj, ("agentId", "entry")),
            cadence=obj.get("cadence", obj.get("schedule")),
            next_run_at=_first_str(obj, ("nextRunAt",)),
            last_run_at=_first_str(obj, ("lastRunAt",)),
            last_run_status=_first_str(obj, ("lastRunStatus",)),
            run_count=_opt_int(obj.get("runCount")),
            runs=runs,
            created_at=_first_str(obj, ("createdAt",)),
            updated_at=_first_str(obj, ("updatedAt",)),
            raw=obj,
        )

    def to_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {"id": self.id, "enabled": self.enabled}
        for attr, key in (
            ("title", "title"),
            ("prompt", "prompt"),
            ("agent_id", "agentId"),
            ("cadence", "cadence"),
            ("next_run_at", "nextRunAt"),
            ("last_run_at", "lastRunAt"),
            ("last_run_status", "lastRunStatus"),
            ("run_count", "runCount"),
            ("created_at", "createdAt"),
            ("updated_at", "updatedAt"),
        ):
            val = getattr(self, attr)
            if val is not None:
                out[key] = val
        if self.runs is not None:
            out["runs"] = [r.to_dict() for r in self.runs]
        return out


@dataclass(frozen=True)
class FleetScheduleRunResult:
    schedule: Optional[FleetSchedule] = None
    run: Optional[FleetScheduleRun] = None
    run_id: Optional[str] = None
    conversation_id: Optional[str] = None
    duplicate: Optional[bool] = None
    raw: Dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_dict(cls, data: Mapping[str, Any], *, schedule_id: str = "") -> "FleetScheduleRunResult":
        obj = _as_dict(data)
        sched = FleetSchedule.from_dict(obj["schedule"], fallback_id=schedule_id) if isinstance(obj.get("schedule"), Mapping) else None
        run = FleetScheduleRun.from_dict(obj["run"], schedule_id=schedule_id) if isinstance(obj.get("run"), Mapping) else None
        return cls(
            schedule=sched,
            run=run,
            run_id=(run.id if run else None) or _first_str(obj, ("runId", "run_id")),
            conversation_id=(run.conversation_id if run else None) or _first_str(obj, ("conversationId",)),
            duplicate=obj.get("duplicate") if isinstance(obj.get("duplicate"), bool) else None,
            raw=obj,
        )

    def to_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {}
        if self.run_id is not None:
            out["runId"] = self.run_id
        if self.conversation_id is not None:
            out["conversationId"] = self.conversation_id
        if self.duplicate is not None:
            out["duplicate"] = self.duplicate
        return out


@dataclass(frozen=True)
class FleetBudgetCap:
    cap_id: str
    label: Optional[str] = None
    scope: Optional[str] = None
    limit: Optional[int] = None
    limit_usd: Optional[float] = None
    spent_micros: Optional[int] = None
    spent_usd: Optional[float] = None
    raw: Dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> "FleetBudgetCap":
        obj = _as_dict(data)
        limit = _opt_int(obj.get("limit"))
        spent = _opt_int(obj.get("spent"))
        if spent is None:
            spent = _opt_int(obj.get("spentMicros"))
        if spent is None:
            spent = _opt_int(obj.get("used"))
        return cls(
            cap_id=_first_str(obj, ("capId", "id")) or "",
            label=_first_str(obj, ("label", "name")),
            scope=_first_str(obj, ("scope",)),
            limit=limit,
            limit_usd=(limit / 1_000_000.0) if limit is not None else None,
            spent_micros=spent,
            spent_usd=(spent / 1_000_000.0) if spent is not None else None,
            raw=obj,
        )

    def to_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {"capId": self.cap_id, "limit": self.limit}
        if self.label is not None:
            out["label"] = self.label
        if self.scope is not None:
            out["scope"] = self.scope
        if self.limit_usd is not None:
            out["limitUsd"] = self.limit_usd
        if self.spent_usd is not None:
            out["spentUsd"] = self.spent_usd
        return out


@dataclass(frozen=True)
class FleetBudget:
    revision: Optional[str] = None
    caps: Optional[List[FleetBudgetCap]] = None
    daily_limit_usd: Optional[float] = None
    monthly_limit_usd: Optional[float] = None
    per_run_limit_usd: Optional[float] = None
    spent_today_usd: Optional[float] = None
    spent_month_usd: Optional[float] = None
    hard_stop: Optional[bool] = None
    alert_threshold_pct: Optional[float] = None
    agent_id: Optional[str] = None
    run_id: Optional[str] = None
    updated_at: Optional[str] = None
    raw: Dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> "FleetBudget":
        obj = _as_dict(data)
        raw_caps = obj.get("caps")
        caps = [FleetBudgetCap.from_dict(c) for c in raw_caps if isinstance(c, Mapping)] if isinstance(raw_caps, list) else None
        return cls(
            revision=_first_str(obj, ("revision", "expectedRevision")),
            caps=caps,
            daily_limit_usd=_opt_float(obj.get("dailyLimitUsd")),
            monthly_limit_usd=_opt_float(obj.get("monthlyLimitUsd")),
            per_run_limit_usd=_opt_float(obj.get("perRunLimitUsd")),
            spent_today_usd=_opt_float(obj.get("spentTodayUsd")),
            spent_month_usd=_opt_float(obj.get("spentMonthUsd")),
            hard_stop=obj.get("hardStop") if isinstance(obj.get("hardStop"), bool) else None,
            alert_threshold_pct=_opt_float(obj.get("alertThresholdPct")),
            agent_id=_first_str(obj, ("agentId",)),
            run_id=_first_str(obj, ("runId",)),
            updated_at=_first_str(obj, ("updatedAt",)),
            raw=obj,
        )

    def to_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {}
        if self.revision is not None:
            out["revision"] = self.revision
        if self.caps is not None:
            out["caps"] = [c.to_dict() for c in self.caps]
        for attr, key in (
            ("daily_limit_usd", "dailyLimitUsd"),
            ("monthly_limit_usd", "monthlyLimitUsd"),
            ("per_run_limit_usd", "perRunLimitUsd"),
            ("spent_today_usd", "spentTodayUsd"),
            ("spent_month_usd", "spentMonthUsd"),
            ("hard_stop", "hardStop"),
            ("alert_threshold_pct", "alertThresholdPct"),
            ("agent_id", "agentId"),
            ("run_id", "runId"),
            ("updated_at", "updatedAt"),
        ):
            val = getattr(self, attr)
            if val is not None:
                out[key] = val
        return out


@dataclass(frozen=True)
class FleetDeleteResult:
    deleted: bool = True
    id: Optional[str] = None
    raw: Dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_dict(cls, data: Mapping[str, Any], *, fallback_id: Optional[str] = None) -> "FleetDeleteResult":
        obj = _as_dict(data)
        return cls(
            deleted=obj["deleted"] if isinstance(obj.get("deleted"), bool) else True,
            id=_first_str(obj, ("id",)) or fallback_id,
            raw=obj,
        )

    def to_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {"deleted": self.deleted}
        if self.id is not None:
            out["id"] = self.id
        return out


# ── Helpers: Signing, Masking, HTTP ────────────────────────────────────────────


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *_args: Any, **_kwargs: Any) -> Any:
        return None


def _sign_webhook_v1(secret: str, timestamp: str, trigger_id: str, event_id: str, raw_body: str) -> str:
    if len(secret) > 0 and len(secret) % 2 == 0 and _HEX_RE.fullmatch(secret):
        key_bytes = bytes.fromhex(secret)
    else:
        key_bytes = secret.encode("utf-8")
    body_hash = hashlib.sha256(raw_body.encode("utf-8")).hexdigest()
    mac = hmac.new(key_bytes, digestmod=hashlib.sha256)
    for item in ("signed-webhook-v1", timestamp, trigger_id, event_id, body_hash):
        encoded = item.encode("utf-8")
        mac.update(struct.pack(">I", len(encoded)))
        mac.update(encoded)
    return mac.hexdigest()


def _secret_variants(secrets: Sequence[str]) -> List[str]:
    variants = set()
    for secret in secrets:
        if not secret:
            continue
        variants.add(secret)
        variants.add(quote(secret, safe=""))
        escaped = json.dumps(secret)[1:-1]
        if escaped:
            variants.add(escaped)
    return sorted(variants, key=len, reverse=True)


def _mask_text(text: str, secrets: Sequence[str]) -> str:
    out = text
    for variant in _secret_variants(secrets):
        if variant and variant in out:
            out = out.replace(variant, "[redacted]")
    return out


def _mask_any(value: Any, secrets: Sequence[str]) -> Any:
    if not secrets:
        return value
    if isinstance(value, str):
        return _mask_text(value, secrets)
    if isinstance(value, list):
        return [_mask_any(item, secrets) for item in value]
    if isinstance(value, Mapping):
        return {_mask_text(str(k), secrets): _mask_any(v, secrets) for k, v in value.items()}
    return value


def _normalize_url(raw_url: str) -> str:
    if not isinstance(raw_url, str) or not raw_url.strip():
        raise FleetError(None, "invalid_url", "FleetClient requires an http:// or https:// base URL.")
    parsed = urlsplit(raw_url.strip())
    if parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username is not None or parsed.password is not None:
        raise FleetError(None, "invalid_url", "Use an http:// or https:// base URL without embedded credentials.")
    return parsed.geturl().rstrip("/")


def _require_non_empty(value: Any, label: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise FleetError(None, "invalid_request", f"{label} must be a non-empty string.")
    return value.strip()


def _resolve_idempotency_key(value: Optional[Union[str, bool]]) -> Optional[str]:
    if value is None or value is False:
        return None
    if value is True:
        return str(uuid.uuid4())
    trimmed = value.strip()
    if not trimmed:
        raise FleetError(None, "invalid_request", "idempotency_key must be a non-empty string.")
    return trimmed


def _parse_stream_frame(event_name: str, event_id: Optional[str], raw_data: str, run_id: str, agent: str) -> FleetStreamEvent:
    try:
        parsed: Any = json.loads(raw_data)
    except ValueError:
        parsed = raw_data
    obj = parsed if isinstance(parsed, Mapping) else {}
    ev_type = _first_str(obj, ("type", "event")) or event_name
    status = _first_str(obj, ("status",))
    text = _first_str(obj, ("delta", "text", "content", "token", "message"))
    if text is None and isinstance(parsed, str):
        text = parsed
    terminal = (
        event_name.lower() in _TERMINAL_STREAM_EVENTS
        or ev_type.lower() in _TERMINAL_STREAM_EVENTS
        or (
            status is not None
            and status.lower() in _SETTLED_STATUSES
            and any(k in ev_type.lower() for k in ("done", "complete", "end", "status", "error"))
        )
    )
    return FleetStreamEvent(
        id=event_id,
        event=event_name,
        type=ev_type,
        run_id=_first_str(obj, ("runId", "conversationId")) or run_id,
        agent=agent,
        data=parsed,
        text=text,
        status=status,
        terminal=terminal,
        timestamp=_first_str(obj, ("timestamp", "at")),
    )


def _map_friendly_budget_changes(patch: Mapping[str, Any], caps: Sequence[FleetBudgetCap]) -> List[Dict[str, Any]]:
    def to_micros(val: Any) -> Optional[int]:
        if val is None:
            return None
        return max(0, round(float(val) * 1_000_000))

    def pick_cap(needles: Sequence[str], fallback: str) -> str:
        for cap in caps:
            hay = f"{cap.cap_id} {cap.label or ''} {cap.scope or ''}".lower()
            if any(n in hay for n in needles):
                return cap.cap_id
        return fallback

    changes: List[Dict[str, Any]] = []
    if "dailyLimitUsd" in patch or "daily_limit_usd" in patch:
        val = patch.get("dailyLimitUsd", patch.get("daily_limit_usd"))
        changes.append({"capId": pick_cap(("daily", "day"), "daily"), "limit": to_micros(val)})
    if "monthlyLimitUsd" in patch or "monthly_limit_usd" in patch:
        val = patch.get("monthlyLimitUsd", patch.get("monthly_limit_usd"))
        changes.append({"capId": pick_cap(("monthly", "month"), "monthly"), "limit": to_micros(val)})
    if "perRunLimitUsd" in patch or "per_run_limit_usd" in patch:
        val = patch.get("perRunLimitUsd", patch.get("per_run_limit_usd"))
        changes.append({"capId": pick_cap(("run", "per_run", "per-run"), "per_run"), "limit": to_micros(val)})
    return changes


def _synthesize_markdown(name: str, role: Optional[str], purpose: Optional[str], responsibilities: Sequence[str], model_id: Optional[str]) -> str:
    lines = ["---", f"name: {name}"]
    if role:
        lines.append(f"role: {role}")
    if model_id:
        lines.append(f"model: {model_id}")
    lines.extend(["---", "", f"# {name}", "", purpose or ""])
    if responsibilities:
        lines.extend(["", "## Responsibilities"])
        lines.extend([f"- {item}" for item in responsibilities])
    return "\n".join(lines).strip() + "\n"


# ── Streaming Iterators ────────────────────────────────────────────────────────


class FleetEventStream:
    """Synchronous SSE iterator yielding ``FleetStreamEvent`` frames with reconnect & Last-Event-ID resume."""

    def __init__(
        self,
        client: "FleetClient",
        agent: str,
        input_data: Any,
        *,
        title: Optional[str] = None,
        metadata: Optional[Mapping[str, Any]] = None,
        idempotency_key: Optional[Union[str, bool]] = None,
        run_id: Optional[str] = None,
        last_event_id: Optional[str] = None,
        surface: Optional[str] = None,
        model_id: Optional[str] = None,
        mode: str = "agent",
        max_reconnects: int = 3,
        reconnect_delay: float = 0.25,
    ) -> None:
        self._client = client
        self._agent = agent
        self._input = input_data
        self._title = title
        self._metadata = metadata
        self._idempotency_key = idempotency_key
        self._run_id = run_id
        self._last_event_id = last_event_id
        self._surface = surface
        self._model_id = model_id
        self._mode = mode
        self._max_reconnects = max(0, int(max_reconnects))
        self._reconnect_delay = max(0.0, float(reconnect_delay))
        self._closed = False
        self._opened = False
        self._response: Any = None

    @property
    def run_id(self) -> Optional[str]:
        return self._run_id

    @property
    def last_event_id(self) -> Optional[str]:
        return self._last_event_id

    def close(self) -> None:
        self._closed = True
        resp = self._response
        self._response = None
        if resp is not None:
            try:
                resp.close()
            except Exception:
                pass

    def __enter__(self) -> "FleetEventStream":
        return self

    def __exit__(self, *_exc: Any) -> None:
        self.close()

    def __iter__(self) -> Iterator[FleetStreamEvent]:
        if self._opened:
            raise FleetError(None, "invalid_request", "FleetEventStream can only be iterated once.")
        self._opened = True
        return self._read()

    def _read(self) -> Iterator[FleetStreamEvent]:
        surface = self._client._pick_primary_surface(self._surface)
        if self._run_id is None:
            run, surface = self._client._dispatch_run(
                self._agent,
                self._input,
                title=self._title,
                metadata=self._metadata,
                idempotency_key=self._idempotency_key,
                surface=self._surface,
                model_id=self._model_id,
                mode=self._mode,
                prefer_async=True,
            )
            self._run_id = run.id
            if not self._run_id:
                raise FleetError(None, "stream_error", "Server did not return a run id for streaming.")

        attempt = 0
        while not self._closed:
            path = self._client._stream_path_for(surface, self._agent, self._run_id)
            headers: Dict[str, str] = {"accept": "text/event-stream"}
            if self._last_event_id is not None:
                headers["last-event-id"] = self._last_event_id

            delivered = False
            ended = False
            try:
                response = self._client._open_raw("GET", path, headers=headers, timeout=self._client.timeout)
                self._response = response
                event_name = ""
                event_id: Optional[str] = None
                data_lines: List[str] = []
                has_data = False

                while not self._closed:
                    raw_line = response.readline()
                    if not raw_line:
                        break
                    line = raw_line.decode("utf-8", errors="replace").rstrip("\r\n")
                    if line == "":
                        if has_data:
                            ev = _parse_stream_frame(event_name or "message", event_id, "\n".join(data_lines), self._run_id, self._agent)
                            if ev.id is not None:
                                self._last_event_id = ev.id
                            delivered = True
                            event_name = ""
                            event_id = None
                            data_lines = []
                            has_data = False
                            yield ev
                            if ev.terminal:
                                ended = True
                                break
                        else:
                            event_name = ""
                            event_id = None
                    elif line.startswith(":"):
                        continue
                    else:
                        if ":" in line:
                            fld, val = line.split(":", 1)
                            if val.startswith(" "):
                                val = val[1:]
                        else:
                            fld, val = line, ""
                        if fld == "data":
                            data_lines.append(val)
                            has_data = True
                        elif fld == "event":
                            event_name = val
                        elif fld == "id" and "\0" not in val:
                            event_id = val

                if not ended and has_data and not self._closed:
                    ev = _parse_stream_frame(event_name or "message", event_id, "\n".join(data_lines), self._run_id, self._agent)
                    if ev.id is not None:
                        self._last_event_id = ev.id
                    delivered = True
                    yield ev
                    if ev.terminal:
                        ended = True
            except FleetError as err:
                if attempt == 0 and (self._surface is None or self._surface == "auto") and self._client.mode == "auto" and _is_fallback_error(err):
                    nxt = "workspace" if surface == "os" else "studio" if surface == "workspace" else None
                    if nxt is not None:
                        surface = nxt
                        continue
                if attempt < self._max_reconnects and err.status in _RETRYABLE_STATUSES:
                    attempt += 1
                    time.sleep(self._reconnect_delay * attempt)
                    continue
                raise
            except (OSError, URLError, HTTPException) as err:
                if self._closed:
                    return
                if attempt < self._max_reconnects:
                    attempt = 1 if delivered else attempt + 1
                    time.sleep(self._reconnect_delay * attempt)
                    continue
                raise self._client._wrap_transport_error(err, path) from None
            finally:
                resp = self._response
                self._response = None
                if resp is not None:
                    try:
                        resp.close()
                    except Exception:
                        pass

            if ended or self._closed:
                return
            return


class AsyncFleetEventStream:
    """Async SSE iterator (`async for event in client.stream(...)`) wrapping ``FleetEventStream`` via ``asyncio.to_thread``."""

    def __init__(self, stream: FleetEventStream) -> None:
        self._stream = stream
        self._iter: Optional[Iterator[FleetStreamEvent]] = None
        self._done = False

    @property
    def run_id(self) -> Optional[str]:
        return self._stream.run_id

    @property
    def last_event_id(self) -> Optional[str]:
        return self._stream.last_event_id

    def __aiter__(self) -> AsyncIterator[FleetStreamEvent]:
        self._iter = iter(self._stream)
        return self

    async def __anext__(self) -> FleetStreamEvent:
        if self._done:
            raise StopAsyncIteration
        if self._iter is None:
            self._iter = iter(self._stream)
        try:
            item = await asyncio.to_thread(next, self._iter, _END)
        except BaseException:
            self.close()
            raise
        if item is _END:
            self.close()
            raise StopAsyncIteration
        return item  # type: ignore[return-value]

    def close(self) -> None:
        self._done = True
        self._stream.close()

    async def aclose(self) -> None:
        self.close()

    async def __aenter__(self) -> "AsyncFleetEventStream":
        return self

    async def __aexit__(self, *_exc: Any) -> None:
        await self.aclose()


# ── Sub-clients (Sync) ─────────────────────────────────────────────────────────


class _FleetTriggers:
    def __init__(self, client: "FleetClient") -> None:
        self._c = client

    def list(self, agent_id: Optional[str] = None) -> List[FleetTrigger]:
        query = {"agentId": agent_id} if agent_id else None
        res = self._c._request_json("GET", "/workspace/triggers", query=query)
        return [FleetTrigger.from_dict(item) for item in _extract_list(res, ("triggers", "items"))]

    def create(
        self,
        agent_id: str,
        *,
        name: Optional[str] = None,
        description: Optional[str] = None,
        enabled: Optional[bool] = None,
        events: Optional[Sequence[str]] = None,
        metadata: Optional[Mapping[str, Any]] = None,
        idempotency_key: Optional[Union[str, bool]] = None,
    ) -> FleetTrigger:
        body: Dict[str, Any] = {"agentId": _require_non_empty(agent_id, "agent_id")}
        if name is not None:
            body["name"] = name
        if description is not None:
            body["description"] = description
        if enabled is not None:
            body["enabled"] = enabled
        if events is not None:
            body["events"] = list(events)
        if metadata is not None:
            body["metadata"] = dict(metadata)
        res = self._c._request_json("POST", "/workspace/triggers", body=body, idempotency_key=idempotency_key)
        return FleetTrigger.from_dict(_unwrap_dict(res, ("trigger", "data")))

    def get(self, trigger_id: str) -> FleetTrigger:
        tid = _require_non_empty(trigger_id, "trigger_id")
        res = self._c._request_json("GET", f"/workspace/triggers/{quote(tid, safe='')}")
        return FleetTrigger.from_dict(_unwrap_dict(res, ("trigger", "data")), fallback_id=tid)

    def fire(
        self,
        trigger_id: str,
        payload: Any,
        *,
        secret: str,
        event_id: Optional[str] = None,
        timestamp: Optional[Union[int, str]] = None,
        idempotency_key: Optional[Union[str, bool]] = None,
    ) -> FleetTriggerReceipt:
        tid = _require_non_empty(trigger_id, "trigger_id")
        sec = _require_non_empty(secret, "secret")
        ev_id = event_id or str(uuid.uuid4())
        ts = str(int(time.time())) if timestamp is None else str(timestamp)
        raw_body = payload if isinstance(payload, str) else json.dumps(payload if payload is not None else {}, ensure_ascii=False)
        sig = _sign_webhook_v1(sec, ts, tid, ev_id, raw_body)
        res = self._c._request_json(
            "POST",
            f"/workspace/triggers/{quote(tid, safe='')}/events",
            raw_body=raw_body,
            headers={
                "content-type": "application/json",
                "x-omega-event-id": ev_id,
                "x-omega-timestamp": ts,
                "x-omega-trigger-signature": sig,
            },
            idempotency_key=idempotency_key,
            omit_auth=True,
            extra_secrets=(sec,),
        )
        return FleetTriggerReceipt.from_dict(_unwrap_dict(res, ("receipt", "data")), trigger_id=tid, fallback_event_id=ev_id)

    def receipts(self, trigger_id: str) -> List[FleetTriggerReceipt]:
        tid = _require_non_empty(trigger_id, "trigger_id")
        res = self._c._request_json("GET", f"/workspace/triggers/{quote(tid, safe='')}/receipts")
        return [FleetTriggerReceipt.from_dict(item, trigger_id=tid) for item in _extract_list(res, ("receipts", "deliveries", "items"))]

    def rotate(self, trigger_id: str, *, previous_secret_grace_seconds: Optional[int] = None) -> FleetTriggerRotateResult:
        tid = _require_non_empty(trigger_id, "trigger_id")
        body: Dict[str, Any] = {}
        if previous_secret_grace_seconds is not None:
            body["previousSecretGraceSeconds"] = previous_secret_grace_seconds
        res = self._c._request_json("POST", f"/workspace/triggers/{quote(tid, safe='')}/rotate", body=body)
        return FleetTriggerRotateResult.from_dict(_unwrap_dict(res, ("trigger", "rotation", "data")), fallback_id=tid)

    def delete_previous_secret(self, trigger_id: str) -> FleetDeleteResult:
        tid = _require_non_empty(trigger_id, "trigger_id")
        res = self._c._request_json("DELETE", f"/workspace/triggers/{quote(tid, safe='')}/previous-secret")
        return FleetDeleteResult.from_dict(_as_dict(res), fallback_id=tid)

    def delete(self, trigger_id: str) -> FleetDeleteResult:
        tid = _require_non_empty(trigger_id, "trigger_id")
        res = self._c._request_json("DELETE", f"/workspace/triggers/{quote(tid, safe='')}")
        return FleetDeleteResult.from_dict(_as_dict(res), fallback_id=tid)


class _FleetSchedules:
    def __init__(self, client: "FleetClient") -> None:
        self._c = client

    def list(self) -> List[FleetSchedule]:
        def call(surface: str) -> List[FleetSchedule]:
            path = "/studio/v1/crons" if surface == "studio" else "/workspace/schedules"
            res = self._c._request_json("GET", path)
            return [FleetSchedule.from_dict(item) for item in _extract_list(res, ("schedules", "crons", "items"))]

        return self._c._try_surfaces(self._c._resolve_surface_order(None, "workspace"), call)

    def create(
        self,
        prompt: str,
        cadence: Any,
        *,
        title: Optional[str] = None,
        kind: Optional[str] = None,
        enabled: bool = True,
        agent_id: Optional[str] = None,
        timezone: Optional[str] = None,
        metadata: Optional[Mapping[str, Any]] = None,
        idempotency_key: Optional[Union[str, bool]] = None,
    ) -> FleetSchedule:
        key = _resolve_idempotency_key(idempotency_key) or str(uuid.uuid4())

        def call(surface: str) -> FleetSchedule:
            if surface == "studio":
                expr = cadence if isinstance(cadence, str) else cadence.get("expr", str(cadence)) if isinstance(cadence, Mapping) else str(cadence)
                body: Dict[str, Any] = {"schedule": expr, "input": prompt}
                if agent_id is not None:
                    body["entry"] = agent_id
                if timezone is not None:
                    body["timezone"] = timezone
                if metadata is not None:
                    body["metadata"] = dict(metadata)
                res = self._c._request_json("POST", "/studio/v1/crons", body=body, idempotency_key=key)
                return FleetSchedule.from_dict(_unwrap_dict(res, ("cron", "schedule", "data")))
            ws_body: Dict[str, Any] = {"prompt": prompt, "cadence": cadence, "enabled": enabled}
            if title is not None:
                ws_body["title"] = title
            if kind is not None:
                ws_body["kind"] = kind
            if agent_id is not None:
                ws_body["agentId"] = agent_id
            if metadata is not None:
                ws_body["metadata"] = dict(metadata)
            res = self._c._request_json("POST", "/workspace/schedules", body=ws_body, idempotency_key=key)
            return FleetSchedule.from_dict(_unwrap_dict(res, ("schedule", "data")))

        return self._c._try_surfaces(self._c._resolve_surface_order(None, "workspace"), call)

    def get(self, schedule_id: str) -> FleetSchedule:
        sid = _require_non_empty(schedule_id, "schedule_id")

        def call(surface: str) -> FleetSchedule:
            path = f"/studio/v1/crons/{quote(sid, safe='')}" if surface == "studio" else f"/workspace/schedules/{quote(sid, safe='')}"
            res = self._c._request_json("GET", path)
            obj = _as_dict(res)
            raw_runs = obj.get("runs")
            runs = [FleetScheduleRun.from_dict(r, schedule_id=sid) for r in raw_runs if isinstance(r, Mapping)] if isinstance(raw_runs, list) else None
            return FleetSchedule.from_dict(_unwrap_dict(obj, ("schedule", "cron", "data")), fallback_id=sid, runs=runs)

        return self._c._try_surfaces(self._c._resolve_surface_order(None, "workspace"), call)

    def update(self, schedule_id: str, **patch: Any) -> FleetSchedule:
        sid = _require_non_empty(schedule_id, "schedule_id")

        def call(surface: str) -> FleetSchedule:
            path = f"/studio/v1/crons/{quote(sid, safe='')}" if surface == "studio" else f"/workspace/schedules/{quote(sid, safe='')}"
            res = self._c._request_json("PATCH", path, body=patch)
            return FleetSchedule.from_dict(_unwrap_dict(res, ("schedule", "cron", "data")), fallback_id=sid)

        return self._c._try_surfaces(self._c._resolve_surface_order(None, "workspace"), call)

    def run_now(self, schedule_id: str, *, idempotency_key: Optional[Union[str, bool]] = None) -> FleetScheduleRunResult:
        sid = _require_non_empty(schedule_id, "schedule_id")
        key = _resolve_idempotency_key(idempotency_key) or str(uuid.uuid4())

        def call(surface: str) -> FleetScheduleRunResult:
            path = f"/studio/v1/crons/{quote(sid, safe='')}/run" if surface == "studio" else f"/workspace/schedules/{quote(sid, safe='')}/run"
            res = self._c._request_json("POST", path, body={"idempotencyKey": key}, idempotency_key=key)
            return FleetScheduleRunResult.from_dict(_as_dict(res), schedule_id=sid)

        return self._c._try_surfaces(self._c._resolve_surface_order(None, "workspace"), call)

    def delete(self, schedule_id: str) -> FleetDeleteResult:
        sid = _require_non_empty(schedule_id, "schedule_id")

        def call(surface: str) -> FleetDeleteResult:
            path = f"/studio/v1/crons/{quote(sid, safe='')}" if surface == "studio" else f"/workspace/schedules/{quote(sid, safe='')}"
            res = self._c._request_json("DELETE", path)
            return FleetDeleteResult.from_dict(_as_dict(res), fallback_id=sid)

        return self._c._try_surfaces(self._c._resolve_surface_order(None, "workspace"), call)


class _FleetBudgets:
    def __init__(self, client: "FleetClient") -> None:
        self._c = client

    def get(
        self,
        *,
        agent_id: Optional[str] = None,
        run_id: Optional[str] = None,
        workspace_id: Optional[str] = None,
    ) -> FleetBudget:
        query = {k: v for k, v in (("agentId", agent_id), ("runId", run_id), ("workspaceId", workspace_id)) if v is not None}
        res = self._c._request_json("GET", "/workspace/cost-caps", query=query or None)
        return FleetBudget.from_dict(_unwrap_dict(res, ("budget", "costCaps", "costCap", "data")))

    def set(self, patch: Mapping[str, Any]) -> FleetBudget:
        if not isinstance(patch, Mapping):
            raise FleetError(None, "invalid_request", "Budget patch must be a mapping.")
        data = dict(patch)
        is_structured = data.get("schema") == "omega-ee/cost-caps-patch/v1" or isinstance(data.get("changes"), list)
        body: Dict[str, Any] = data
        if is_structured:
            sel = data.get("selection")
            if isinstance(sel, Mapping):
                selection = {"agentId": sel.get("agentId"), "runId": sel.get("runId")}
            else:
                selection = {
                    "agentId": data.get("agentId", data.get("agent_id")),
                    "runId": data.get("runId", data.get("run_id")),
                }
            expected_rev = data.get("expectedRevision", data.get("expected_revision"))
            if expected_rev is None:
                current = self.get(agent_id=selection["agentId"], run_id=selection["runId"])
                expected_rev = current.revision or ""
            body = {
                "schema": "omega-ee/cost-caps-patch/v1",
                "selection": selection,
                "expectedRevision": expected_rev,
                "changes": list(data.get("changes") or []),
            }
        try:
            res = self._c._request_json("PATCH", "/workspace/cost-caps", body=body)
            return FleetBudget.from_dict(_unwrap_dict(res, ("budget", "costCaps", "costCap", "data")))
        except FleetError as err:
            if not is_structured and err.status in (400, 422):
                agent_id = data.get("agentId", data.get("agent_id"))
                run_id = data.get("runId", data.get("run_id"))
                current = self.get(agent_id=agent_id, run_id=run_id)
                changes = _map_friendly_budget_changes(data, current.caps or ())
                if changes and current.revision is not None:
                    res = self._c._request_json(
                        "PATCH",
                        "/workspace/cost-caps",
                        body={
                            "schema": "omega-ee/cost-caps-patch/v1",
                            "selection": {"agentId": agent_id, "runId": run_id},
                            "expectedRevision": current.revision,
                            "changes": changes,
                        },
                    )
                    return FleetBudget.from_dict(_unwrap_dict(res, ("budget", "costCaps", "costCap", "data")))
            if err.status == 405:
                res = self._c._request_json("PUT", "/workspace/cost-caps", body=body)
                return FleetBudget.from_dict(_unwrap_dict(res, ("budget", "costCaps", "costCap", "data")))
            raise


# ── Synchronous FleetClient ────────────────────────────────────────────────────


class FleetClient:
    """Synchronous HTTP/SSE client for Omega Fleet (Console, Workspace, Studio)."""

    def __init__(
        self,
        url: Optional[str] = None,
        api_key: Optional[str] = None,
        *,
        token: Optional[str] = None,
        mode: str = "auto",
        timeout: float = _DEFAULT_TIMEOUT,
        max_retries: int = _DEFAULT_MAX_RETRIES,
        retry_base_delay: float = _DEFAULT_RETRY_BASE_DELAY,
        headers: Optional[Mapping[str, str]] = None,
    ) -> None:
        raw_url = url if url is not None else (os.environ.get("OMEGA_CONSOLE_URL") or os.environ.get("OMEGA_SERVER_URL") or _DEFAULT_URL)
        self.url = _normalize_url(raw_url)
        raw_token = api_key if api_key is not None else (token if token is not None else (os.environ.get("OMEGA_API_KEY") or os.environ.get("OMEGA_TOKEN")))
        self._token: Optional[str] = raw_token.strip() if isinstance(raw_token, str) and raw_token.strip() else None
        if mode not in ("auto", "console", "workspace", "studio"):
            raise FleetError(None, "invalid_request", f"Invalid FleetClient mode: {mode!r}.")
        self.mode = mode
        if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or not math.isfinite(timeout) or timeout <= 0:
            raise FleetError(None, "invalid_request", "timeout must be a finite positive number of seconds.")
        self.timeout = float(timeout)
        self.max_retries = max(0, int(max_retries))
        self.retry_base_delay = max(0.0, float(retry_base_delay))
        self._headers: Dict[str, str] = {str(k).lower(): str(v) for k, v in (headers or {}).items()}
        self._opener = build_opener(ProxyHandler({}), _NoRedirect())
        self.triggers = _FleetTriggers(self)
        self.schedules = _FleetSchedules(self)
        self.budgets = _FleetBudgets(self)

    @property
    def fleet(self) -> "FleetClient":
        return self

    def close(self) -> None:
        return None

    def __enter__(self) -> "FleetClient":
        return self

    def __exit__(self, *_exc: Any) -> None:
        self.close()

    def list(
        self,
        *,
        include_archived: Optional[bool] = None,
        status: Optional[str] = None,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
        surface: Optional[str] = None,
    ) -> List[FleetAgent]:
        query = {
            k: v
            for k, v in (
                ("includeArchived", "true" if include_archived else "false") if include_archived is not None else ("includeArchived", None),
                ("status", status),
                ("limit", limit),
                ("cursor", cursor),
            )
            if v is not None
        }

        def call(surf: str) -> List[FleetAgent]:
            if surf == "os":
                res = self._request_json("GET", "/os/agents", query=query or None)
                return [FleetAgent.from_dict(a, surface="os") for a in _extract_list(res, ("agents", "items"))]
            if surf == "workspace":
                try:
                    res = self._request_json("GET", "/workspace/workforce", query=query or None)
                except FleetError as err:
                    if _is_fallback_error(err):
                        res = self._request_json("GET", "/workspace/workforce/agents", query=query or None)
                    else:
                        raise
                return [FleetAgent.from_dict(a, surface="workspace") for a in _extract_list(res, ("agents", "workforce", "items"))]
            try:
                res = self._request_json("GET", "/studio/v1/assistants", query=query or None)
            except FleetError as err:
                if _is_fallback_error(err):
                    res = self._request_json("GET", "/studio/v1/entries")
                else:
                    raise
            return [FleetAgent.from_dict(a, surface="studio") for a in _extract_list(res, ("presets", "assistants", "entries", "items"))]

        return self._try_surfaces(self._resolve_surface_order(surface, "os"), call)

    def get(self, agent: str, *, surface: Optional[str] = None) -> FleetAgent:
        aid = _require_non_empty(agent, "agent")

        def call(surf: str) -> FleetAgent:
            if surf == "os":
                res = self._request_json("GET", f"/os/agents/{quote(aid, safe='')}")
                return FleetAgent.from_dict(_unwrap_dict(res, ("agent", "data")), surface="os", fallback_name=aid)
            if surf == "workspace":
                res = self._request_json("GET", f"/workspace/workforce/agents/{quote(aid, safe='')}")
                return FleetAgent.from_dict(_unwrap_dict(res, ("agent", "data")), surface="workspace", fallback_name=aid)
            res = self._request_json("GET", f"/studio/v1/assistants/{quote(aid, safe='')}")
            return FleetAgent.from_dict(_unwrap_dict(res, ("assistant", "preset", "data")), surface="studio", fallback_name=aid)

        return self._try_surfaces(self._resolve_surface_order(surface, "os"), call)

    def create(
        self,
        *,
        name: Optional[str] = None,
        markdown: Optional[str] = None,
        role: Optional[str] = None,
        purpose: Optional[str] = None,
        responsibilities: Optional[Union[Sequence[str], str]] = None,
        work_mode: Optional[str] = None,
        connector_binding_ids: Optional[Sequence[str]] = None,
        model_id: Optional[str] = None,
        tools: Optional[Sequence[str]] = None,
        metadata: Optional[Mapping[str, Any]] = None,
        idempotency_key: Optional[Union[str, bool]] = None,
    ) -> FleetAgent:
        if isinstance(markdown, str) and markdown.strip():
            body: Dict[str, Any] = {"markdown": markdown}
            if name is not None:
                body["name"] = name
            if metadata is not None:
                body["metadata"] = dict(metadata)
            res = self._request_json("POST", "/os/agents", body=body, idempotency_key=idempotency_key)
            return FleetAgent.from_dict(_unwrap_dict(res, ("agent", "data")), surface="os", fallback_name=name)

        agent_name = _require_non_empty(name, "name")
        resp_list: List[str]
        if isinstance(responsibilities, str):
            resp_list = [s.strip() for s in re.split(r"\r?\n|;", responsibilities) if s.strip()]
        elif responsibilities is not None:
            resp_list = [str(s) for s in responsibilities]
        else:
            resp_list = []

        if self.mode == "studio":
            cfg: Dict[str, Any] = {}
            if model_id is not None:
                cfg["model"] = model_id
            if tools is not None:
                cfg["tools"] = list(tools)
            if metadata is not None:
                cfg["metadata"] = dict(metadata)
            res = self._request_json(
                "POST",
                "/studio/v1/assistants",
                body={"name": agent_name, "description": purpose or role or "", "config": cfg},
                idempotency_key=idempotency_key,
            )
            return FleetAgent.from_dict(_unwrap_dict(res, ("assistant", "preset", "data")), surface="studio", fallback_name=agent_name)

        if self.mode == "console":
            md = _synthesize_markdown(agent_name, role, purpose, resp_list, model_id)
            res = self._request_json("POST", "/os/agents", body={"name": agent_name, "markdown": md}, idempotency_key=idempotency_key)
            return FleetAgent.from_dict(_unwrap_dict(res, ("agent", "data")), surface="os", fallback_name=agent_name)

        wf_body: Dict[str, Any] = {
            "name": agent_name,
            "responsibilities": resp_list,
            "workMode": work_mode or "on_demand",
            "connectorBindingIds": list(connector_binding_ids) if connector_binding_ids is not None else [],
        }
        if role is not None:
            wf_body["role"] = role
        if purpose is not None:
            wf_body["purpose"] = purpose
        if model_id is not None:
            wf_body["modelId"] = model_id
        if tools is not None:
            wf_body["tools"] = list(tools)
        if metadata is not None:
            wf_body["metadata"] = dict(metadata)
        try:
            res = self._request_json("POST", "/workspace/workforce/agents", body=wf_body, idempotency_key=idempotency_key)
            return FleetAgent.from_dict(_unwrap_dict(res, ("agent", "data")), surface="workspace", fallback_name=agent_name)
        except FleetError as err:
            if self.mode == "auto" and _is_fallback_error(err):
                md = _synthesize_markdown(agent_name, role, purpose, resp_list, model_id)
                res = self._request_json("POST", "/os/agents", body={"name": agent_name, "markdown": md}, idempotency_key=idempotency_key)
                return FleetAgent.from_dict(_unwrap_dict(res, ("agent", "data")), surface="os", fallback_name=agent_name)
            raise

    def deploy(
        self,
        agent: str,
        *,
        surface: Optional[str] = None,
        idempotency_key: Optional[Union[str, bool]] = None,
    ) -> FleetAgent:
        aid = _require_non_empty(agent, "agent")

        def call(surf: str) -> FleetAgent:
            if surf == "os":
                res = self._request_json("POST", f"/os/agents/{quote(aid, safe='')}/deploy", body={}, idempotency_key=idempotency_key)
                return FleetAgent.from_dict(_unwrap_dict(res, ("agent", "deployment", "data")), surface="os", fallback_name=aid)
            if surf == "workspace":
                res = self._request_json(
                    "POST",
                    f"/workspace/workforce/agents/{quote(aid, safe='')}/control",
                    body={"action": "start"},
                    idempotency_key=idempotency_key,
                )
                return FleetAgent.from_dict(_unwrap_dict(res, ("agent", "data")), surface="workspace", fallback_name=aid)
            res = self._request_json("GET", f"/studio/v1/assistants/{quote(aid, safe='')}")
            return FleetAgent.from_dict(_unwrap_dict(res, ("assistant", "preset", "data")), surface="studio", fallback_name=aid)

        return self._try_surfaces(self._resolve_surface_order(surface, "os"), call)

    def invoke(
        self,
        agent: str,
        input: Any,
        *,
        title: Optional[str] = None,
        metadata: Optional[Mapping[str, Any]] = None,
        wait: bool = True,
        async_run: bool = False,
        idempotency_key: Optional[Union[str, bool]] = None,
        timeout: Optional[float] = None,
        poll_interval: float = _DEFAULT_POLL_INTERVAL,
        surface: Optional[str] = None,
        model_id: Optional[str] = None,
        mode: str = "agent",
    ) -> FleetRun:
        aid = _require_non_empty(agent, "agent")
        should_wait = False if async_run else wait
        run, used_surface = self._dispatch_run(
            aid,
            input,
            title=title,
            metadata=metadata,
            idempotency_key=idempotency_key,
            surface=surface,
            model_id=model_id,
            mode=mode,
            prefer_async=not should_wait,
        )
        if not should_wait or run.status.lower() in _SETTLED_STATUSES:
            return run

        deadline = time.monotonic() + (timeout if timeout is not None else self.timeout)
        latest = run
        while latest.status.lower() not in _SETTLED_STATUSES:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise FleetError(None, "timeout", f"Timed out waiting for run {latest.id} to settle (status={latest.status}).")
            time.sleep(min(poll_interval, remaining))
            latest = self.get_run(latest.id, agent=aid if used_surface == "os" else None, surface=used_surface)
        return latest

    def stream(
        self,
        agent: str,
        input: Any = "",
        *,
        title: Optional[str] = None,
        metadata: Optional[Mapping[str, Any]] = None,
        idempotency_key: Optional[Union[str, bool]] = None,
        run_id: Optional[str] = None,
        last_event_id: Optional[str] = None,
        surface: Optional[str] = None,
        model_id: Optional[str] = None,
        mode: str = "agent",
        max_reconnects: int = 3,
        reconnect_delay: float = 0.25,
    ) -> FleetEventStream:
        aid = _require_non_empty(agent, "agent")
        return FleetEventStream(
            self,
            aid,
            input,
            title=title,
            metadata=metadata,
            idempotency_key=idempotency_key,
            run_id=run_id,
            last_event_id=last_event_id,
            surface=surface,
            model_id=model_id,
            mode=mode,
            max_reconnects=max_reconnects,
            reconnect_delay=reconnect_delay,
        )

    def runs(
        self,
        agent: Optional[str] = None,
        *,
        status: Optional[str] = None,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
        offset: Optional[int] = None,
        surface: Optional[str] = None,
    ) -> List[FleetRun]:
        q = {k: v for k, v in (("status", status), ("limit", limit), ("cursor", cursor), ("offset", offset)) if v is not None}

        def call(surf: str) -> List[FleetRun]:
            if surf == "os" and agent is not None:
                res = self._request_json("GET", f"/os/agents/{quote(agent, safe='')}/runs", query=q or None)
                return [FleetRun.from_dict(r, surface="os", fallback_agent=agent) for r in _extract_list(res, ("runs", "conversations", "items"))]
            if surf == "workspace" or (surf == "os" and agent is None):
                if agent is not None:
                    try:
                        res = self._request_json("GET", f"/workspace/workforce/agents/{quote(agent, safe='')}/runs", query=q or None)
                        return [FleetRun.from_dict(r, surface="workspace", fallback_agent=agent) for r in _extract_list(res, ("runs", "conversations", "items"))]
                    except FleetError as err:
                        if not _is_fallback_error(err):
                            raise
                ws_q = {**q, "agentId": agent} if agent is not None else q
                res = self._request_json("GET", "/workspace/conversations", query=ws_q or None)
                return [FleetRun.from_dict(r, surface="workspace", fallback_agent=agent) for r in _extract_list(res, ("conversations", "runs", "items"))]
            st_q = {**q, "entry": agent} if agent is not None else q
            res = self._request_json("GET", "/studio/v1/runs", query=st_q or None)
            return [FleetRun.from_dict(r, surface="studio", fallback_agent=agent) for r in _extract_list(res, ("runs", "items"))]

        return self._try_surfaces(self._resolve_surface_order(surface, "os" if agent is not None else "workspace"), call)

    def get_run(self, run_id: str, *, agent: Optional[str] = None, surface: Optional[str] = None) -> FleetRun:
        rid = _require_non_empty(run_id, "run_id")

        def call(surf: str) -> FleetRun:
            if surf == "os" and agent is not None:
                res = self._request_json("GET", f"/os/agents/{quote(agent, safe='')}/runs/{quote(rid, safe='')}")
                return FleetRun.from_dict(_unwrap_dict(res, ("run", "conversation", "data")), surface="os", fallback_agent=agent, fallback_id=rid)
            if surf == "workspace" or (surf == "os" and agent is None):
                res = self._request_json("GET", f"/workspace/conversations/{quote(rid, safe='')}")
                return FleetRun.from_dict(_unwrap_dict(res, ("conversation", "run", "data")), surface="workspace", fallback_agent=agent, fallback_id=rid)
            res = self._request_json("GET", f"/studio/v1/runs/{quote(rid, safe='')}")
            return FleetRun.from_dict(_unwrap_dict(res, ("run", "data")), surface="studio", fallback_agent=agent, fallback_id=rid)

        return self._try_surfaces(self._resolve_surface_order(surface, "os" if agent is not None else "workspace"), call)

    def logs(
        self,
        run_id: str,
        *,
        since: Optional[str] = None,
        limit: Optional[int] = None,
        agent: Optional[str] = None,
        surface: Optional[str] = None,
    ) -> List[FleetLogEntry]:
        rid = _require_non_empty(run_id, "run_id")
        q = {k: v for k, v in (("since", since), ("limit", limit)) if v is not None}

        def call(surf: str) -> List[FleetLogEntry]:
            if surf == "workspace":
                res = self._request_json("GET", f"/workspace/conversations/{quote(rid, safe='')}/observations", query=q or None)
            elif surf == "os":
                res = self._request_json("GET", f"/os/processes/{quote(rid, safe='')}/events", query=q or None)
            else:
                res = self._request_json("GET", f"/studio/v1/runs/{quote(rid, safe='')}")
            return [FleetLogEntry.from_dict(item) for item in _extract_list(res, ("observations", "events", "logs", "steps", "items"))]

        return self._try_surfaces(self._resolve_surface_order(surface, "workspace"), call)

    def rewind(
        self,
        run_id: str,
        *,
        step: Optional[Union[int, str]] = None,
        up_to_message_id: Optional[str] = None,
        checkpoint_id: Optional[str] = None,
        input: Any = None,
        idempotency_key: Optional[Union[str, bool]] = None,
        surface: Optional[str] = None,
    ) -> FleetForkResult:
        if step is None and up_to_message_id is None and checkpoint_id is None:
            raise FleetError(None, "invalid_request", "rewind() requires step, up_to_message_id, or checkpoint_id.")
        return self.fork(
            run_id,
            step=step,
            up_to_message_id=up_to_message_id,
            checkpoint_id=checkpoint_id,
            input=input,
            idempotency_key=idempotency_key,
            surface=surface,
        )

    def fork(
        self,
        run_id: str,
        *,
        step: Optional[Union[int, str]] = None,
        up_to_message_id: Optional[str] = None,
        checkpoint_id: Optional[str] = None,
        input: Any = None,
        idempotency_key: Optional[Union[str, bool]] = None,
        surface: Optional[str] = None,
    ) -> FleetForkResult:
        rid = _require_non_empty(run_id, "run_id")

        def call(surf: str) -> FleetForkResult:
            if surf == "studio":
                cp_id = checkpoint_id
                if cp_id is None and step is not None:
                    if isinstance(step, str) and not step.strip().isdigit():
                        cp_id = step.strip()
                    else:
                        step_num = int(step)
                        cp_id = self._resolve_studio_checkpoint_id(rid, step_num)
                body: Dict[str, Any] = {}
                if cp_id is not None:
                    body["checkpointId"] = cp_id
                if input is not None:
                    body["input"] = input
                res = self._request_json("POST", f"/studio/v1/runs/{quote(rid, safe='')}/fork", body=body, idempotency_key=idempotency_key)
                return FleetForkResult.from_dict(_as_dict(res), source_run_id=rid, checkpoint_id=cp_id)

            msg_id = up_to_message_id
            if msg_id is None and step is not None:
                if isinstance(step, str) and not step.strip().isdigit():
                    msg_id = step.strip()
                else:
                    step_num = int(step)
                    msg_id = self._resolve_workspace_message_id(rid, step_num)
            ws_body: Dict[str, Any] = {}
            if msg_id is not None:
                ws_body["upToMessageId"] = msg_id
            res = self._request_json("POST", f"/workspace/conversations/{quote(rid, safe='')}/fork", body=ws_body, idempotency_key=idempotency_key)
            return FleetForkResult.from_dict(_as_dict(res), source_run_id=rid, up_to_message_id=msg_id)

        return self._try_surfaces(self._resolve_surface_order(surface, "workspace"), call)

    def approvals(
        self,
        *,
        conversation_id: Optional[str] = None,
        run_id: Optional[str] = None,
        status: Optional[str] = None,
        state: Optional[str] = None,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
        surface: Optional[str] = None,
    ) -> List[FleetApproval]:
        def call(surf: str) -> List[FleetApproval]:
            if surf == "studio":
                q = {k: v for k, v in (("runId", run_id or conversation_id), ("status", status), ("limit", limit), ("cursor", cursor)) if v is not None}
                res = self._request_json("GET", "/studio/v1/approvals", query=q or None)
            else:
                state_param = state or ("decided" if status in ("decided", "resolved") else None)
                q = {
                    k: v
                    for k, v in (
                        ("conversationId", conversation_id or run_id),
                        ("state", state_param),
                        ("status", None if state_param is not None else status),
                        ("limit", limit),
                        ("cursor", cursor),
                    )
                    if v is not None
                }
                res = self._request_json("GET", "/workspace/approvals", query=q or None)
            return [FleetApproval.from_dict(item) for item in _extract_list(res, ("approvals", "items"))]

        return self._try_surfaces(self._resolve_surface_order(surface, "workspace"), call)

    def approve(
        self,
        approval_id: str,
        *,
        reason: Optional[str] = None,
        arguments: Optional[Mapping[str, Any]] = None,
        response: Optional[str] = None,
        idempotency_key: Optional[Union[str, bool]] = None,
        surface: Optional[str] = None,
    ) -> FleetApprovalDecision:
        aid = _require_non_empty(approval_id, "approval_id")
        key = _resolve_idempotency_key(idempotency_key)

        def call(surf: str) -> FleetApprovalDecision:
            if surf == "studio":
                body: Dict[str, Any] = {"decision": "edit" if arguments is not None else "respond" if response is not None else "approve"}
                if reason is not None:
                    body["reason"] = reason
                if arguments is not None:
                    body["edits"] = dict(arguments)
                if response is not None:
                    body["response"] = response
                res = self._request_json("POST", f"/studio/v1/approvals/{quote(aid, safe='')}/decide", body=body, idempotency_key=key)
                return FleetApprovalDecision.from_dict(_as_dict(res), approval_id=aid, decision="approve", reason=reason)
            ws_body: Dict[str, Any] = {"decision": "respond" if response is not None else "approve"}
            if reason is not None:
                ws_body["reason"] = reason
            if arguments is not None:
                ws_body["arguments"] = dict(arguments)
            if response is not None:
                ws_body["response"] = response
            if key is not None:
                ws_body["idempotencyKey"] = key
            res = self._request_json("POST", f"/workspace/approvals/{quote(aid, safe='')}", body=ws_body, idempotency_key=key)
            return FleetApprovalDecision.from_dict(_as_dict(res), approval_id=aid, decision="approve", reason=reason)

        return self._try_surfaces(self._resolve_surface_order(surface, "workspace"), call)

    def reject(
        self,
        approval_id: str,
        *,
        reason: str,
        idempotency_key: Optional[Union[str, bool]] = None,
        surface: Optional[str] = None,
    ) -> FleetApprovalDecision:
        aid = _require_non_empty(approval_id, "approval_id")
        why = _require_non_empty(reason, "reason")
        key = _resolve_idempotency_key(idempotency_key)

        def call(surf: str) -> FleetApprovalDecision:
            if surf == "studio":
                res = self._request_json("POST", f"/studio/v1/approvals/{quote(aid, safe='')}/decide", body={"decision": "deny", "reason": why}, idempotency_key=key)
                return FleetApprovalDecision.from_dict(_as_dict(res), approval_id=aid, decision="deny", reason=why)
            ws_body: Dict[str, Any] = {"decision": "deny", "reason": why}
            if key is not None:
                ws_body["idempotencyKey"] = key
            res = self._request_json("POST", f"/workspace/approvals/{quote(aid, safe='')}", body=ws_body, idempotency_key=key)
            return FleetApprovalDecision.from_dict(_as_dict(res), approval_id=aid, decision="deny", reason=why)

        return self._try_surfaces(self._resolve_surface_order(surface, "workspace"), call)

    def pause(
        self,
        target: str,
        *,
        target_kind: str = "agent",
        reason: Optional[str] = None,
        idempotency_key: Optional[Union[str, bool]] = None,
        surface: Optional[str] = None,
    ) -> FleetControlResult:
        return self._control(target, "pause", target_kind=target_kind, reason=reason, idempotency_key=idempotency_key, surface=surface)

    def resume(
        self,
        target: str,
        *,
        target_kind: str = "agent",
        reason: Optional[str] = None,
        idempotency_key: Optional[Union[str, bool]] = None,
        surface: Optional[str] = None,
    ) -> FleetControlResult:
        return self._control(target, "resume", target_kind=target_kind, reason=reason, idempotency_key=idempotency_key, surface=surface)

    def delete(self, agent: str, *, surface: Optional[str] = None) -> FleetDeleteResult:
        aid = _require_non_empty(agent, "agent")

        def call(surf: str) -> FleetDeleteResult:
            path = (
                f"/os/agents/{quote(aid, safe='')}"
                if surf == "os"
                else f"/workspace/workforce/agents/{quote(aid, safe='')}"
                if surf == "workspace"
                else f"/studio/v1/assistants/{quote(aid, safe='')}"
            )
            res = self._request_json("DELETE", path)
            return FleetDeleteResult.from_dict(_as_dict(res), fallback_id=aid)

        return self._try_surfaces(self._resolve_surface_order(surface, "os"), call)

    # ── Internal transport & helpers ───────────────────────────────────────────

    def _control(
        self,
        target: str,
        action: str,
        *,
        target_kind: str,
        reason: Optional[str],
        idempotency_key: Optional[Union[str, bool]],
        surface: Optional[str],
    ) -> FleetControlResult:
        tid = _require_non_empty(target, "target")
        body: Dict[str, Any] = {"reason": reason} if reason is not None else {}
        if target_kind == "process":
            res = self._request_json("POST", f"/os/processes/{quote(tid, safe='')}/{action}", body=body, idempotency_key=idempotency_key)
            return FleetControlResult.from_dict(_as_dict(res), target=tid, target_kind=target_kind, action=action)
        if target_kind == "run":
            def call_run(surf: str) -> FleetControlResult:
                path = f"/studio/v1/runs/{quote(tid, safe='')}/{action}" if surf == "studio" else f"/workspace/conversations/{quote(tid, safe='')}/{action}"
                res = self._request_json("POST", path, body=body, idempotency_key=idempotency_key)
                return FleetControlResult.from_dict(_as_dict(res), target=tid, target_kind=target_kind, action=action)

            return self._try_surfaces(self._resolve_surface_order(surface, "workspace"), call_run)

        def call_agent(surf: str) -> FleetControlResult:
            if surf == "os":
                res = self._request_json("POST", f"/os/agents/{quote(tid, safe='')}/{action}", body=body, idempotency_key=idempotency_key)
            elif surf == "workspace":
                wf_body = {"action": "start" if action == "resume" else "pause", **body}
                res = self._request_json("POST", f"/workspace/workforce/agents/{quote(tid, safe='')}/control", body=wf_body, idempotency_key=idempotency_key)
            else:
                res = self._request_json("POST", f"/studio/v1/runs/{quote(tid, safe='')}/{action}", body=body, idempotency_key=idempotency_key)
            return FleetControlResult.from_dict(_as_dict(res), target=tid, target_kind=target_kind, action=action)

        return self._try_surfaces(self._resolve_surface_order(surface, "os"), call_agent)

    def _dispatch_run(
        self,
        agent_id: str,
        input_data: Any,
        *,
        title: Optional[str],
        metadata: Optional[Mapping[str, Any]],
        idempotency_key: Optional[Union[str, bool]],
        surface: Optional[str],
        model_id: Optional[str],
        mode: str,
        prefer_async: bool,
    ) -> Tuple[FleetRun, str]:
        def call(surf: str) -> Tuple[FleetRun, str]:
            if surf == "os":
                body: Dict[str, Any] = {"input": input_data}
                if title is not None:
                    body["title"] = title
                if metadata is not None:
                    body["metadata"] = dict(metadata)
                if model_id is not None:
                    body["modelId"] = model_id
                res = self._request_json("POST", f"/os/agents/{quote(agent_id, safe='')}/runs", body=body, idempotency_key=idempotency_key)
                return FleetRun.from_dict(_unwrap_dict(res, ("run", "conversation", "data")), surface="os", fallback_agent=agent_id), "os"
            if surf == "workspace":
                ws_body: Dict[str, Any] = {
                    "agentId": agent_id,
                    "input": input_data if isinstance(input_data, str) else json.dumps(input_data, ensure_ascii=False),
                    "mode": mode,
                }
                if not isinstance(input_data, str):
                    ws_body["payload"] = input_data
                if title is not None:
                    ws_body["title"] = title
                if metadata is not None:
                    ws_body["metadata"] = dict(metadata)
                if model_id is not None:
                    ws_body["modelId"] = model_id
                res = self._request_json("POST", "/workspace/conversations", body=ws_body, idempotency_key=idempotency_key)
                return FleetRun.from_dict(_unwrap_dict(res, ("conversation", "run", "data")), surface="workspace", fallback_agent=agent_id), "workspace"
            st_headers = {"prefer": "respond-async"} if prefer_async else None
            st_body: Dict[str, Any] = {"entry": agent_id, "input": input_data}
            if metadata is not None:
                st_body["metadata"] = dict(metadata)
            res = self._request_json("POST", "/studio/v1/runs", body=st_body, headers=st_headers, idempotency_key=idempotency_key)
            return FleetRun.from_dict(_unwrap_dict(res, ("run", "data")), surface="studio", fallback_agent=agent_id), "studio"

        return self._try_surfaces(self._resolve_surface_order(surface, "os"), call)

    def _resolve_workspace_message_id(self, run_id: str, step: int) -> str:
        if step < 0:
            raise FleetError(None, "invalid_request", f"Invalid step {step}: must be >= 0.")
        res = self._request_json("GET", f"/workspace/conversations/{quote(run_id, safe='')}")
        conv = _unwrap_dict(res, ("conversation", "run", "data"))
        items = _extract_list(conv, ("messages", "steps"))
        if not items:
            raise FleetNotFoundError(404, "not_found", f"Run {run_id} has no messages or steps to rewind to.")
        chosen = next((m for m in items if m.get("step") == step or m.get("index") == step or m.get("seq") == step), None)
        if chosen is None:
            idx = 0 if step == 0 else step - 1
            if idx < 0 or idx >= len(items):
                raise FleetValidationError(400, "invalid_request", f"Step {step} is out of range for run {run_id} (1..{len(items)}).")
            chosen = items[idx]
        msg_id = _first_str(chosen, ("id", "messageId", "stepId"))
        if msg_id is None:
            raise FleetError(None, "invalid_request", f"Step {step} in run {run_id} has no id.")
        return msg_id

    def _resolve_studio_checkpoint_id(self, run_id: str, step: int) -> str:
        if step < 0:
            raise FleetError(None, "invalid_request", f"Invalid step {step}: must be >= 0.")
        try:
            res = self._request_json("GET", f"/studio/v1/runs/{quote(run_id, safe='')}/checkpoints")
            items = _extract_list(res, ("checkpoints", "items"))
        except FleetError as err:
            if not _is_fallback_error(err):
                raise
            run_res = self._request_json("GET", f"/studio/v1/runs/{quote(run_id, safe='')}")
            items = _extract_list(run_res, ("checkpoints", "steps"))
        if not items:
            raise FleetNotFoundError(404, "not_found", f"Run {run_id} has no checkpoints to fork from.")
        chosen = next((c for c in items if c.get("superstep") == step or c.get("step") == step), None)
        if chosen is None:
            idx = 0 if step == 0 else step - 1
            if idx < 0 or idx >= len(items):
                raise FleetValidationError(400, "invalid_request", f"Step {step} is out of range for run {run_id} (1..{len(items)}).")
            chosen = items[idx]
        cp_id = _first_str(chosen, ("checkpointId", "checkpoint_id", "id"))
        if cp_id is None:
            raise FleetError(None, "invalid_request", f"Checkpoint at step {step} in run {run_id} has no id.")
        return cp_id

    def _pick_primary_surface(self, surface: Optional[str]) -> str:
        if surface is not None and surface != "auto":
            return surface
        if self.mode == "console":
            return "os"
        if self.mode == "workspace":
            return "workspace"
        if self.mode == "studio":
            return "studio"
        return "os"

    def _resolve_surface_order(self, surface: Optional[str], auto_primary: str) -> Tuple[str, ...]:
        if surface is not None and surface != "auto":
            return (surface,)
        if self.mode == "console":
            return ("os", "workspace")
        if self.mode == "workspace":
            return ("workspace",)
        if self.mode == "studio":
            return ("studio",)
        return ("os", "workspace", "studio") if auto_primary == "os" else ("workspace", "os", "studio")

    def _stream_path_for(self, surface: str, agent: str, run_id: str) -> str:
        if surface == "os":
            return f"/os/agents/{quote(agent, safe='')}/runs/{quote(run_id, safe='')}/events"
        if surface == "workspace":
            return f"/workspace/conversations/{quote(run_id, safe='')}/events"
        return f"/studio/v1/runs/{quote(run_id, safe='')}/stream"

    def _try_surfaces(self, surfaces: Sequence[str], fn: Any) -> Any:
        last_err: Optional[Exception] = None
        for idx, surf in enumerate(surfaces):
            try:
                return fn(surf)
            except FleetError as err:
                last_err = err
                if idx < len(surfaces) - 1 and _is_fallback_error(err):
                    continue
                raise
        assert last_err is not None
        raise last_err

    def _secrets(self, extra: Sequence[str] = ()) -> List[str]:
        out: List[str] = []
        if self._token:
            out.append(self._token)
        for item in extra:
            if item:
                out.append(item)
        return out

    def _build_url(self, path: str, query: Optional[Mapping[str, Any]] = None) -> str:
        clean = path if path.startswith("/") else "/" + path
        url = self.url + clean
        if query:
            qs = urlencode([(k, str(v)) for k, v in query.items() if v is not None])
            if qs:
                url = f"{url}?{qs}"
        return url

    def _open_raw(
        self,
        method: str,
        path: str,
        *,
        query: Optional[Mapping[str, Any]] = None,
        body: Any = _MISSING,
        raw_body: Optional[str] = None,
        headers: Optional[Mapping[str, str]] = None,
        timeout: Optional[float] = None,
        omit_auth: bool = False,
        extra_secrets: Sequence[str] = (),
    ) -> Any:
        req_headers: Dict[str, str] = {**self._headers, "accept": "application/json"}
        if headers:
            for k, v in headers.items():
                req_headers[k.lower()] = v
        if not omit_auth and self._token and "authorization" not in req_headers:
            req_headers["authorization"] = f"Bearer {self._token}"

        data: Optional[bytes] = None
        if raw_body is not None:
            data = raw_body.encode("utf-8")
            req_headers.setdefault("content-type", "application/json")
        elif body is not _MISSING:
            data = json.dumps(body, ensure_ascii=False, allow_nan=False).encode("utf-8")
            req_headers.setdefault("content-type", "application/json")

        req = Request(self._build_url(path, query), data=data, headers=req_headers, method=method)
        try:
            return self._opener.open(req, timeout=self.timeout if timeout is None else timeout)
        except HTTPError as response:
            with response:
                status = response.code
                if 300 <= status < 400:
                    raise FleetError(status, "redirect_refused", "The server redirected the request; redirects are not followed.", path=path) from None
                raw_text = ""
                try:
                    raw_text = response.read(64 * 1024).decode("utf-8", errors="replace")
                except Exception:
                    raw_text = ""
                retry_after = response.headers.get("Retry-After") if response.headers else None
            err = self._build_http_error(status, raw_text, path, extra_secrets)
            setattr(err, "_retry_after", retry_after)
            raise err from None

    def _request_json(
        self,
        method: str,
        path: str,
        *,
        query: Optional[Mapping[str, Any]] = None,
        body: Any = _MISSING,
        raw_body: Optional[str] = None,
        headers: Optional[Mapping[str, str]] = None,
        idempotency_key: Optional[Union[str, bool]] = None,
        omit_auth: bool = False,
        extra_secrets: Sequence[str] = (),
    ) -> Any:
        resolved_key = _resolve_idempotency_key(idempotency_key)
        req_headers = dict(headers or {})
        if resolved_key is not None:
            req_headers["idempotency-key"] = resolved_key

        can_retry = method in ("GET", "HEAD") or resolved_key is not None
        max_retries = self.max_retries if can_retry else 0

        attempt = 0
        while True:
            try:
                response = self._open_raw(
                    method,
                    path,
                    query=query,
                    body=body,
                    raw_body=raw_body,
                    headers=req_headers,
                    omit_auth=omit_auth,
                    extra_secrets=extra_secrets,
                )
                with response:
                    raw_bytes = response.read()
                if not raw_bytes or not raw_bytes.strip():
                    return {}
                try:
                    return json.loads(raw_bytes.decode("utf-8"))
                except ValueError:
                    return {"text": raw_bytes.decode("utf-8", errors="replace")}
            except FleetError as err:
                if attempt < max_retries and err.status in _RETRYABLE_STATUSES:
                    delay = self._retry_delay(attempt, getattr(err, "_retry_after", None))
                    attempt += 1
                    time.sleep(delay)
                    continue
                raise
            except (OSError, URLError, HTTPException) as err:
                if attempt < max_retries:
                    delay = self._retry_delay(attempt, None)
                    attempt += 1
                    time.sleep(delay)
                    continue
                raise self._wrap_transport_error(err, path, extra_secrets) from None

    def _retry_delay(self, attempt: int, retry_after: Optional[str]) -> float:
        if retry_after is not None:
            try:
                secs = float(retry_after)
                if math.isfinite(secs) and secs >= 0:
                    return min(_MAX_RETRY_DELAY, secs)
            except ValueError:
                pass
        return min(_MAX_RETRY_DELAY, self.retry_base_delay * (2 ** attempt))

    def _build_http_error(self, status: int, raw_text: str, path: str, extra_secrets: Sequence[str] = ()) -> FleetError:
        secrets = self._secrets(extra_secrets)
        parsed: Any = None
        if raw_text.strip():
            try:
                parsed = json.loads(raw_text)
            except ValueError:
                parsed = None
        obj = parsed if isinstance(parsed, Mapping) else {}
        nested = obj.get("error") if isinstance(obj.get("error"), Mapping) else {}
        server_code = (
            _first_str(nested, ("code", "reason"))
            or _first_str(obj, ("code", "reason"))
            or (_ROUTE_NOT_IN_MANIFEST_CODE if obj.get("error") == _ROUTE_NOT_IN_MANIFEST_CODE else None)
        )
        server_msg = (
            _first_str(nested, ("message", "detail"))
            or _first_str(obj, ("message", "detail"))
            or (obj.get("error") if isinstance(obj.get("error"), str) else None)
            or (raw_text.strip()[:500] if raw_text.strip() else None)
        )
        code = _mask_text(server_code, secrets) if server_code else _default_code_for_status(status)
        message = _mask_text(server_msg or f"HTTP {status} on {path}", secrets)
        details_src = nested or obj
        details = _mask_any(dict(details_src), secrets) if details_src else None
        err_cls = _error_class_for_status(status)
        return err_cls(status, code, message, details, path=path)

    def _wrap_transport_error(self, err: Exception, path: str, extra_secrets: Sequence[str] = ()) -> FleetError:
        secrets = self._secrets(extra_secrets)
        msg = _mask_text(f"Network request to {path} failed: {err}", secrets)
        return FleetError(None, "network_error", msg, path=path)


# ── Asynchronous AsyncFleetClient ──────────────────────────────────────────────


class _AsyncFleetTriggers:
    def __init__(self, sync_triggers: _FleetTriggers) -> None:
        self._t = sync_triggers

    async def list(self, agent_id: Optional[str] = None) -> List[FleetTrigger]:
        return await asyncio.to_thread(self._t.list, agent_id)

    async def create(self, agent_id: str, **kwargs: Any) -> FleetTrigger:
        return await asyncio.to_thread(self._t.create, agent_id, **kwargs)

    async def get(self, trigger_id: str) -> FleetTrigger:
        return await asyncio.to_thread(self._t.get, trigger_id)

    async def fire(self, trigger_id: str, payload: Any, **kwargs: Any) -> FleetTriggerReceipt:
        return await asyncio.to_thread(self._t.fire, trigger_id, payload, **kwargs)

    async def receipts(self, trigger_id: str) -> List[FleetTriggerReceipt]:
        return await asyncio.to_thread(self._t.receipts, trigger_id)

    async def rotate(self, trigger_id: str, **kwargs: Any) -> FleetTriggerRotateResult:
        return await asyncio.to_thread(self._t.rotate, trigger_id, **kwargs)

    async def delete_previous_secret(self, trigger_id: str) -> FleetDeleteResult:
        return await asyncio.to_thread(self._t.delete_previous_secret, trigger_id)

    async def delete(self, trigger_id: str) -> FleetDeleteResult:
        return await asyncio.to_thread(self._t.delete, trigger_id)


class _AsyncFleetSchedules:
    def __init__(self, sync_schedules: _FleetSchedules) -> None:
        self._s = sync_schedules

    async def list(self) -> List[FleetSchedule]:
        return await asyncio.to_thread(self._s.list)

    async def create(self, prompt: str, cadence: Any, **kwargs: Any) -> FleetSchedule:
        return await asyncio.to_thread(self._s.create, prompt, cadence, **kwargs)

    async def get(self, schedule_id: str) -> FleetSchedule:
        return await asyncio.to_thread(self._s.get, schedule_id)

    async def update(self, schedule_id: str, **patch: Any) -> FleetSchedule:
        return await asyncio.to_thread(self._s.update, schedule_id, **patch)

    async def run_now(self, schedule_id: str, **kwargs: Any) -> FleetScheduleRunResult:
        return await asyncio.to_thread(self._s.run_now, schedule_id, **kwargs)

    async def delete(self, schedule_id: str) -> FleetDeleteResult:
        return await asyncio.to_thread(self._s.delete, schedule_id)


class _AsyncFleetBudgets:
    def __init__(self, sync_budgets: _FleetBudgets) -> None:
        self._b = sync_budgets

    async def get(self, **kwargs: Any) -> FleetBudget:
        return await asyncio.to_thread(self._b.get, **kwargs)

    async def set(self, patch: Mapping[str, Any]) -> FleetBudget:
        return await asyncio.to_thread(self._b.set, patch)


class AsyncFleetClient:
    """Asyncio HTTP/SSE client for Omega Fleet with native ``async for`` SSE streaming."""

    def __init__(
        self,
        url: Optional[str] = None,
        api_key: Optional[str] = None,
        *,
        token: Optional[str] = None,
        mode: str = "auto",
        timeout: float = _DEFAULT_TIMEOUT,
        max_retries: int = _DEFAULT_MAX_RETRIES,
        retry_base_delay: float = _DEFAULT_RETRY_BASE_DELAY,
        headers: Optional[Mapping[str, str]] = None,
    ) -> None:
        self._sync = FleetClient(
            url=url,
            api_key=api_key,
            token=token,
            mode=mode,
            timeout=timeout,
            max_retries=max_retries,
            retry_base_delay=retry_base_delay,
            headers=headers,
        )
        self.url = self._sync.url
        self.mode = self._sync.mode
        self.timeout = self._sync.timeout
        self.triggers = _AsyncFleetTriggers(self._sync.triggers)
        self.schedules = _AsyncFleetSchedules(self._sync.schedules)
        self.budgets = _AsyncFleetBudgets(self._sync.budgets)

    @property
    def fleet(self) -> "AsyncFleetClient":
        return self

    async def close(self) -> None:
        await self.aclose()

    async def aclose(self) -> None:
        self._sync.close()

    async def __aenter__(self) -> "AsyncFleetClient":
        return self

    async def __aexit__(self, *_exc: Any) -> None:
        await self.aclose()

    async def list(self, **kwargs: Any) -> List[FleetAgent]:
        return await asyncio.to_thread(self._sync.list, **kwargs)

    async def get(self, agent: str, **kwargs: Any) -> FleetAgent:
        return await asyncio.to_thread(self._sync.get, agent, **kwargs)

    async def create(self, **kwargs: Any) -> FleetAgent:
        return await asyncio.to_thread(self._sync.create, **kwargs)

    async def deploy(self, agent: str, **kwargs: Any) -> FleetAgent:
        return await asyncio.to_thread(self._sync.deploy, agent, **kwargs)

    async def invoke(self, agent: str, input: Any, **kwargs: Any) -> FleetRun:
        return await asyncio.to_thread(self._sync.invoke, agent, input, **kwargs)

    def stream(self, agent: str, input: Any = "", **kwargs: Any) -> AsyncFleetEventStream:
        return AsyncFleetEventStream(self._sync.stream(agent, input, **kwargs))

    async def runs(self, agent: Optional[str] = None, **kwargs: Any) -> List[FleetRun]:
        return await asyncio.to_thread(self._sync.runs, agent, **kwargs)

    async def get_run(self, run_id: str, **kwargs: Any) -> FleetRun:
        return await asyncio.to_thread(self._sync.get_run, run_id, **kwargs)

    async def logs(self, run_id: str, **kwargs: Any) -> List[FleetLogEntry]:
        return await asyncio.to_thread(self._sync.logs, run_id, **kwargs)

    async def rewind(self, run_id: str, **kwargs: Any) -> FleetForkResult:
        return await asyncio.to_thread(self._sync.rewind, run_id, **kwargs)

    async def fork(self, run_id: str, **kwargs: Any) -> FleetForkResult:
        return await asyncio.to_thread(self._sync.fork, run_id, **kwargs)

    async def approvals(self, **kwargs: Any) -> List[FleetApproval]:
        return await asyncio.to_thread(self._sync.approvals, **kwargs)

    async def approve(self, approval_id: str, **kwargs: Any) -> FleetApprovalDecision:
        return await asyncio.to_thread(self._sync.approve, approval_id, **kwargs)

    async def reject(self, approval_id: str, **kwargs: Any) -> FleetApprovalDecision:
        return await asyncio.to_thread(self._sync.reject, approval_id, **kwargs)

    async def pause(self, target: str, **kwargs: Any) -> FleetControlResult:
        return await asyncio.to_thread(self._sync.pause, target, **kwargs)

    async def resume(self, target: str, **kwargs: Any) -> FleetControlResult:
        return await asyncio.to_thread(self._sync.resume, target, **kwargs)

    async def delete(self, agent: str, **kwargs: Any) -> FleetDeleteResult:
        return await asyncio.to_thread(self._sync.delete, agent, **kwargs)


__all__ = [
    "FleetClient",
    "AsyncFleetClient",
    "FleetEventStream",
    "AsyncFleetEventStream",
    "FleetError",
    "FleetAuthError",
    "FleetNotFoundError",
    "FleetConflictError",
    "FleetBudgetError",
    "FleetValidationError",
    "FleetRateLimitError",
    "FleetServerError",
    "FleetAgent",
    "FleetRunMessage",
    "FleetRun",
    "FleetStreamEvent",
    "FleetLogEntry",
    "FleetForkResult",
    "FleetApproval",
    "FleetApprovalDecision",
    "FleetControlResult",
    "FleetTrigger",
    "FleetTriggerReceipt",
    "FleetTriggerRotateResult",
    "FleetSchedule",
    "FleetScheduleRun",
    "FleetScheduleRunResult",
    "FleetBudgetCap",
    "FleetBudget",
    "FleetDeleteResult",
]
