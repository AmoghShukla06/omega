"""Comprehensive tests for sync FleetClient and async AsyncFleetClient over real loopback HTTP/SSE."""
from __future__ import annotations

import asyncio
import hashlib
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import struct
import threading
import time
from typing import Any, Dict, List
from urllib.parse import parse_qs, urlsplit

import pytest

import omega_client
from omega_client import (
    AsyncFleetClient,
    FleetAgent,
    FleetApproval,
    FleetAuthError,
    FleetBudgetError,
    FleetClient,
    FleetConflictError,
    FleetError,
    FleetNotFoundError,
    FleetRun,
)
from omega_client.aio import AsyncClient, async_connect


_TEST_HEX_KEY = "aa" * 16
_ROTATED_HEX_KEY = "bb" * 16


def _verify_signed_webhook_v1(secret: str, timestamp: str, trigger_id: str, event_id: str, raw_body: str) -> str:
    if len(secret) > 0 and len(secret) % 2 == 0 and all(c in "0123456789abcdefABCDEF" for c in secret):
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


class _FleetMockState:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.requests: List[Dict[str, Any]] = []
        self.poll_counts: Dict[str, int] = {}
        self.retry_counts: Dict[str, int] = {}


def _make_handler(state: _FleetMockState):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, _fmt: str, *_args: Any) -> None:
            return None

        def _send_json(self, status: int, body: Any, headers: Dict[str, str] | None = None) -> None:
            raw = json.dumps(body).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            for k, v in (headers or {}).items():
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(raw)

        def _handle(self, method: str) -> None:
            parsed_url = urlsplit(self.path)
            pathname = parsed_url.path
            query = {k: v[0] for k, v in parse_qs(parsed_url.query).items()}
            length = int(self.headers.get("Content-Length", "0"))
            raw_body = self.rfile.read(length).decode("utf-8") if length > 0 else ""
            try:
                body = json.loads(raw_body) if raw_body else {}
            except ValueError:
                body = {}
            with state.lock:
                state.requests.append({
                    "method": method,
                    "path": pathname,
                    "query": query,
                    "headers": {k.lower(): v for k, v in self.headers.items()},
                    "raw_body": raw_body,
                    "body": body,
                })

            # Error taxonomy & masking routes
            if pathname == "/os/agents/redirect-me":
                self.send_response(302)
                self.send_header("Location", "https://example.invalid/redirect")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return

            if pathname == "/os/agents/echo-secret":
                tok = (self.headers.get("Authorization") or "").replace("Bearer ", "")
                self._send_json(401, {"error": {"code": "unauthorized", "message": f"Invalid key {tok}", "details": {"key": tok}}})
                return

            if pathname == "/os/agents/budget-hit":
                self._send_json(402, {"error": {"code": "budget_exceeded", "message": "Daily cap reached"}})
                return

            if pathname == "/os/agents/conflict-hit":
                self._send_json(409, {"error": {"code": "revision_mismatch", "message": "Stale revision"}})
                return

            # Retry routes
            if pathname == "/os/agents/flaky-get" and method == "GET":
                with state.lock:
                    n = state.retry_counts.get("flaky-get", 0) + 1
                    state.retry_counts["flaky-get"] = n
                if n <= 2:
                    self._send_json(503, {"error": {"code": "unavailable", "message": "transient"}})
                    return
                self._send_json(200, {"agent": {"id": "flaky-get", "name": "flaky-get", "status": "ready"}})
                return

            if pathname == "/os/agents/flaky-post/runs" and method == "POST":
                key = self.headers.get("Idempotency-Key") or "none"
                bucket = f"flaky-post:{key}"
                with state.lock:
                    n = state.retry_counts.get(bucket, 0) + 1
                    state.retry_counts[bucket] = n
                if n == 1:
                    self._send_json(429, {"error": {"code": "rate_limited", "message": "retry"}}, {"Retry-After": "0"})
                    return
                self._send_json(200, {"run": {"id": "run_keyed_ok", "status": "succeeded", "output": "ok"}})
                return

            # OS agents
            if pathname == "/os/agents" and method == "GET":
                self._send_json(200, {"agents": [{"id": "ag_1", "name": "triage-bot", "status": "ready", "version": 2}]})
                return
            if pathname == "/os/agents" and method == "POST":
                self._send_json(201, {"agent": {"id": "ag_md", "name": body.get("name", "md-agent"), "markdown": body.get("markdown"), "status": "draft"}})
                return
            if pathname == "/os/agents/triage-bot" and method == "GET":
                self._send_json(200, {"agent": {"id": "ag_1", "name": "triage-bot", "status": "ready", "version": 2}})
                return
            if pathname == "/os/agents/triage-bot/deploy" and method == "POST":
                self._send_json(200, {"agent": {"id": "ag_1", "name": "triage-bot", "status": "running", "version": 3}})
                return
            if pathname == "/os/agents/triage-bot/pause" and method == "POST":
                self._send_json(200, {"status": "paused"})
                return
            if pathname == "/os/agents/triage-bot/resume" and method == "POST":
                self._send_json(200, {"status": "running"})
                return
            if pathname == "/os/agents/triage-bot" and method == "DELETE":
                self._send_json(200, {"deleted": True, "id": "triage-bot"})
                return

            # OS runs + polling + SSE
            if pathname == "/os/agents/triage-bot/runs" and method == "POST":
                if body.get("input") == "stream-test":
                    self._send_json(202, {"run": {"id": "run_sse_1", "status": "running"}})
                    return
                if body.get("input") == "wait-approval":
                    self._send_json(202, {"run": {"id": "run_wait_1", "status": "running"}})
                    return
                self._send_json(202, {"run": {"id": "run_poll_1", "status": "running"}})
                return
            if pathname == "/os/agents/triage-bot/runs" and method == "GET":
                self._send_json(200, {"runs": [{"id": "run_poll_1", "agent": "triage-bot", "status": "succeeded"}]})
                return
            if pathname == "/os/agents/triage-bot/runs/run_poll_1" and method == "GET":
                with state.lock:
                    c = state.poll_counts.get("run_poll_1", 0) + 1
                    state.poll_counts["run_poll_1"] = c
                if c < 2:
                    self._send_json(200, {"run": {"id": "run_poll_1", "status": "running"}})
                else:
                    self._send_json(200, {"run": {"id": "run_poll_1", "status": "succeeded", "output": "resolved", "costUsd": 0.005}})
                return
            if pathname == "/os/agents/triage-bot/runs/run_wait_1" and method == "GET":
                self._send_json(200, {"run": {"id": "run_wait_1", "status": "waiting_approval"}})
                return
            if pathname == "/os/agents/triage-bot/runs/run_sse_1/events" and method == "GET":
                last_id = self.headers.get("Last-Event-ID")
                frames: List[str] = []
                if last_id == "ev_1":
                    frames.append(f"id: ev_2\nevent: token\ndata: {json.dumps({'type': 'token', 'text': ' world'})}\n\n")
                    frames.append(f"id: ev_3\nevent: done\ndata: {json.dumps({'type': 'done', 'status': 'succeeded'})}\n\n")
                else:
                    frames.append(": heartbeat\n\n")
                    frames.append(f"id: ev_1\nevent: token\ndata: {json.dumps({'type': 'token', 'text': 'hello'})}\n\n")
                    frames.append(f"id: ev_2\nevent: token\ndata: {json.dumps({'type': 'token', 'text': ' world'})}\n\n")
                    frames.append(f"id: ev_3\nevent: run.completed\ndata: {json.dumps({'type': 'run.completed', 'status': 'succeeded'})}\n\n")
                payload = "".join(frames).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                for chunk in frames:
                    self.wfile.write(chunk.encode("utf-8"))
                    self.wfile.flush()
                    time.sleep(0.005)
                return

            # Workforce
            if pathname == "/workspace/workforce" and method == "GET":
                self._send_json(200, {"agents": [{"id": "wf_1", "name": "billing-bot", "role": "Finance", "status": "ready"}]})
                return
            if pathname == "/workspace/workforce/agents" and method == "POST":
                self._send_json(201, {"agent": {"id": "wf_new", "name": body.get("name"), "role": body.get("role"), "purpose": body.get("purpose"), "responsibilities": body.get("responsibilities"), "status": "ready"}})
                return
            if pathname == "/workspace/workforce/agents/wf_1/control" and method == "POST":
                status = "paused" if body.get("action") == "pause" else "running"
                self._send_json(200, {"agent": {"id": "wf_1", "name": "billing-bot", "status": status}, "status": status})
                return
            if pathname == "/workspace/workforce/agents/wf_1" and method == "DELETE":
                self._send_json(200, {"deleted": True, "id": "wf_1"})
                return

            # Conversations, logs, fork, control
            if pathname == "/workspace/conversations" and method == "POST":
                self._send_json(201, {"conversation": {"id": "conv_1", "agentId": body.get("agentId"), "status": "done", "output": "ws-result"}})
                return
            if pathname == "/workspace/conversations" and method == "GET":
                self._send_json(200, {"conversations": [{"id": "conv_1", "status": "done", "title": "Audit"}]})
                return
            if pathname == "/workspace/conversations/conv_1" and method == "GET":
                self._send_json(200, {
                    "conversation": {
                        "id": "conv_1",
                        "status": "done",
                        "messages": [
                            {"id": "m_1", "role": "user", "content": "one"},
                            {"id": "m_2", "role": "assistant", "content": "two"},
                            {"id": "m_3", "role": "assistant", "content": "three"},
                        ],
                    }
                })
                return
            if pathname == "/workspace/conversations/conv_1/observations" and method == "GET":
                self._send_json(200, {"observations": [{"id": "obs_1", "seq": 1, "type": "tool.call", "message": "ledger.check"}]})
                return
            if pathname == "/workspace/conversations/conv_1/fork" and method == "POST":
                self._send_json(201, {"conversation": {"id": "conv_forked", "status": "active", "upToMessageId": body.get("upToMessageId")}})
                return
            if pathname == "/workspace/conversations/conv_1/pause" and method == "POST":
                self._send_json(200, {"status": "paused"})
                return
            if pathname == "/workspace/conversations/conv_1/resume" and method == "POST":
                self._send_json(200, {"status": "active"})
                return

            # Approvals
            if pathname == "/workspace/approvals" and method == "GET":
                self._send_json(200, {"approvals": [{"id": "ap_1", "conversationId": "conv_1", "status": "pending", "tool": "stripe.refund"}]})
                return
            if pathname == "/workspace/approvals/ap_1" and method == "POST":
                self._send_json(200, {"approvalId": "ap_1", "decision": body.get("decision"), "status": "approved" if body.get("decision") == "approve" else "denied", "duplicate": False})
                return

            # Triggers (signed-webhook-v1)
            if pathname == "/workspace/triggers" and method == "GET":
                self._send_json(200, {"triggers": [{"id": "trg_1", "agentId": "wf_1", "enabled": True}]})
                return
            if pathname == "/workspace/triggers" and method == "POST":
                self._send_json(201, {"trigger": {"id": "trg_1", "agentId": body.get("agentId"), "secret": _TEST_HEX_KEY, "enabled": True}})
                return
            if pathname == "/workspace/triggers/trg_1" and method == "GET":
                self._send_json(200, {"trigger": {"id": "trg_1", "agentId": "wf_1", "enabled": True}})
                return
            if pathname == "/workspace/triggers/trg_1/events" and method == "POST":
                ev_id = self.headers.get("X-Omega-Event-ID") or ""
                ts = self.headers.get("X-Omega-Timestamp") or ""
                sig = self.headers.get("X-Omega-Trigger-Signature") or ""
                expected = _verify_signed_webhook_v1(_TEST_HEX_KEY, ts, "trg_1", ev_id, raw_body)
                if sig != expected:
                    self._send_json(401, {"error": {"code": "invalid_signature", "message": f"bad sig with {_TEST_HEX_KEY}"}})
                    return
                self._send_json(201, {"receipt": {"id": "rcpt_1", "triggerId": "trg_1", "eventId": ev_id, "runId": "conv_trg", "status": "accepted"}})
                return
            if pathname == "/workspace/triggers/trg_1/receipts" and method == "GET":
                self._send_json(200, {"receipts": [{"id": "rcpt_1", "triggerId": "trg_1", "eventId": "ev_1", "status": "accepted"}]})
                return
            if pathname == "/workspace/triggers/trg_1/rotate" and method == "POST":
                self._send_json(200, {"trigger": {"id": "trg_1", "secret": _ROTATED_HEX_KEY}})
                return
            if pathname == "/workspace/triggers/trg_1/previous-secret" and method == "DELETE":
                self._send_json(200, {"deleted": True, "id": "trg_1"})
                return
            if pathname == "/workspace/triggers/trg_1" and method == "DELETE":
                self._send_json(200, {"deleted": True, "id": "trg_1"})
                return

            # Schedules
            if pathname == "/workspace/schedules" and method == "GET":
                self._send_json(200, {"schedules": [{"id": "sch_1", "title": "Daily", "enabled": True}]})
                return
            if pathname == "/workspace/schedules" and method == "POST":
                self._send_json(201, {"schedule": {"id": "sch_2", "title": body.get("title", "S"), "prompt": body.get("prompt"), "enabled": True}})
                return
            if pathname == "/workspace/schedules/sch_1" and method == "GET":
                self._send_json(200, {"schedule": {"id": "sch_1", "title": "Daily", "enabled": True}, "runs": [{"id": "srun_1", "scheduleId": "sch_1", "status": "fired"}]})
                return
            if pathname == "/workspace/schedules/sch_1" and method == "PATCH":
                self._send_json(200, {"schedule": {"id": "sch_1", "title": body.get("title", "Daily"), "enabled": body.get("enabled", True)}})
                return
            if pathname == "/workspace/schedules/sch_1/run" and method == "POST":
                self._send_json(200, {"schedule": {"id": "sch_1", "enabled": True}, "run": {"id": "srun_now", "scheduleId": "sch_1", "status": "fired", "conversationId": "conv_sch"}, "duplicate": False})
                return
            if pathname == "/workspace/schedules/sch_1" and method == "DELETE":
                self._send_json(200, {"deleted": True, "id": "sch_1"})
                return

            # Budgets / cost-caps
            if pathname == "/workspace/cost-caps" and method == "GET":
                self._send_json(200, {
                    "revision": "rev_1",
                    "caps": [{"capId": "cap_daily", "label": "Daily cap", "scope": "daily", "limit": 20_000_000, "spent": 1_500_000}],
                })
                return
            if pathname == "/workspace/cost-caps" and method == "PATCH":
                if body.get("schema") != "omega-ee/cost-caps-patch/v1":
                    self._send_json(400, {"error": {"code": "invalid_schema", "message": "omega-ee/cost-caps-patch/v1 required"}})
                    return
                self._send_json(200, {"revision": "rev_2", "caps": body.get("changes", [])})
                return

            # Studio mode
            if pathname == "/studio/v1/assistants" and method == "GET":
                self._send_json(200, {"presets": [{"id": "asst_1", "name": "studio-bot"}]})
                return
            if pathname == "/studio/v1/runs/sr_1/checkpoints" and method == "GET":
                self._send_json(200, {"checkpoints": [{"checkpointId": "cp_1", "superstep": 1}, {"checkpointId": "cp_2", "superstep": 2}]})
                return
            if pathname == "/studio/v1/runs/sr_1/fork" and method == "POST":
                self._send_json(201, {"run": {"id": "sr_forked", "status": "succeeded", "checkpointId": body.get("checkpointId")}})
                return

            self._send_json(404, {"error": {"code": "not_found", "message": f"No route {method} {pathname}"}})

        def do_GET(self) -> None:
            self._handle("GET")

        def do_POST(self) -> None:
            self._handle("POST")

        def do_PATCH(self) -> None:
            self._handle("PATCH")

        def do_PUT(self) -> None:
            self._handle("PUT")

        def do_DELETE(self) -> None:
            self._handle("DELETE")

    return Handler


@pytest.fixture(scope="module")
def fleet_server():
    state = _FleetMockState()
    server = ThreadingHTTPServer(("127.0.0.1", 0), _make_handler(state))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    host, port = server.server_address
    yield f"http://{host}:{port}", state
    server.shutdown()
    server.server_close()


def test_sync_fleet_client_full_lifecycle(fleet_server):
    base_url, state = fleet_server
    with FleetClient(url=base_url, api_key="py-test-key", retry_base_delay=0.005) as fleet:
        assert fleet.fleet is fleet
        agents = fleet.list()
        assert len(agents) == 1 and isinstance(agents[0], FleetAgent)
        assert agents[0].name == "triage-bot"
        assert agents[0].to_dict()["name"] == "triage-bot"

        ws_agents = fleet.list(surface="workspace")
        assert ws_agents[0].id == "wf_1"

        one = fleet.get("triage-bot")
        assert one.version == 2

        md_agent = fleet.create(name="md-agent", markdown="---\nname: md-agent\n---\nHi")
        assert md_agent.id == "ag_md"

        wf_agent = fleet.create(name="invoice-bot", role="Finance", purpose="Check bills", responsibilities=["Check totals"])
        assert wf_agent.id == "wf_new"

        assert fleet.deploy("triage-bot").status == "running"
        assert fleet.deploy("wf_1", surface="workspace").status == "running"

        # Invoke sync poll, waiting_approval, async, workspace
        run = fleet.invoke("triage-bot", "triage ticket", poll_interval=0.01, idempotency_key=True)
        assert isinstance(run, FleetRun)
        assert run.status == "succeeded"
        assert run.output == "resolved"

        waiting = fleet.invoke("triage-bot", "wait-approval", poll_interval=0.01)
        assert waiting.status == "waiting_approval"

        async_run = fleet.invoke("triage-bot", "bg", async_run=True)
        assert async_run.status == "running"

        ws_run = fleet.invoke("wf_1", "audit", surface="workspace")
        assert ws_run.id == "conv_1" and ws_run.status == "done"

        # SSE streaming + Last-Event-ID resume
        with fleet.stream("triage-bot", "stream-test") as stream:
            events = list(stream)
            assert stream.run_id == "run_sse_1"
            assert stream.last_event_id == "ev_3"
        assert "".join(e.text for e in events if e.text) == "hello world"
        assert events[-1].terminal is True

        resumed = list(fleet.stream("triage-bot", run_id="run_sse_1", last_event_id="ev_1"))
        assert [e.id for e in resumed] == ["ev_2", "ev_3"]

        # Runs, get_run, logs, rewind/fork, studio fork
        assert fleet.runs("triage-bot")[0].id == "run_poll_1"
        assert fleet.runs()[0].id == "conv_1"
        assert len(fleet.get_run("conv_1").messages or []) == 3
        assert fleet.logs("conv_1")[0].type == "tool.call"

        rewound = fleet.rewind("conv_1", step=2, idempotency_key="rw-py-1")
        assert rewound.run_id == "conv_forked"
        assert rewound.up_to_message_id == "m_2"

        studio = FleetClient(url=base_url, api_key="py-test-key", mode="studio")
        assert studio.list()[0].name == "studio-bot"
        st_fork = studio.fork("sr_1", step=2)
        assert st_fork.run_id == "sr_forked" and st_fork.checkpoint_id == "cp_2"

        # Approvals
        approvals = fleet.approvals(conversation_id="conv_1")
        assert isinstance(approvals[0], FleetApproval) and approvals[0].id == "ap_1"
        assert fleet.approve("ap_1", reason="ok", arguments={"amount": 50}, idempotency_key="ap-py-1").decision == "approve"
        assert fleet.reject("ap_1", reason="denied").decision == "deny"

        # Pause / resume
        assert fleet.pause("triage-bot").status == "paused"
        assert fleet.resume("triage-bot").status == "running"
        assert fleet.pause("wf_1", surface="workspace").status == "paused"
        assert fleet.resume("wf_1", surface="workspace").status == "running"
        assert fleet.pause("conv_1", target_kind="run").status == "paused"
        assert fleet.resume("conv_1", target_kind="run").status == "active"

        # Triggers (signed-webhook-v1)
        assert fleet.triggers.create("wf_1").id == "trg_1"
        assert len(fleet.triggers.list("wf_1")) == 1
        assert fleet.triggers.get("trg_1").id == "trg_1"
        rcpt = fleet.triggers.fire(
            "trg_1",
            {"ticket": "T-9"},
            secret=_TEST_HEX_KEY,
            event_id="evt_py_1",
            timestamp=1733184000,
        )
        assert rcpt.id == "rcpt_1" and rcpt.run_id == "conv_trg"
        fire_req = [r for r in state.requests if r["path"] == "/workspace/triggers/trg_1/events"][-1]
        assert "authorization" not in fire_req["headers"]
        assert fleet.triggers.receipts("trg_1")[0].id == "rcpt_1"
        assert fleet.triggers.rotate("trg_1", previous_secret_grace_seconds=60).secret == _ROTATED_HEX_KEY
        assert fleet.triggers.delete_previous_secret("trg_1").deleted is True
        assert fleet.triggers.delete("trg_1").deleted is True

        # Schedules
        assert fleet.schedules.list()[0].id == "sch_1"
        assert fleet.schedules.create("Daily report", "0 9 * * *", title="Daily").id == "sch_2"
        got_sch = fleet.schedules.get("sch_1")
        assert got_sch.runs and got_sch.runs[0].id == "srun_1"
        assert fleet.schedules.update("sch_1", enabled=False).enabled is False
        assert fleet.schedules.run_now("sch_1", idempotency_key="sch-py-1").conversation_id == "conv_sch"
        assert fleet.schedules.delete("sch_1").deleted is True

        # Budgets
        snap = fleet.budgets.get()
        assert snap.revision == "rev_1" and snap.caps and snap.caps[0].limit_usd == 20.0
        updated = fleet.budgets.set({"changes": [{"capId": "cap_daily", "limit": 30_000_000}]})
        assert updated.revision == "rev_2" and updated.caps and updated.caps[0].limit_usd == 30.0
        updated_usd = fleet.budgets.set({"dailyLimitUsd": 45.0})
        assert updated_usd.revision == "rev_2" and updated_usd.caps and updated_usd.caps[0].limit_usd == 45.0

        # Delete
        assert fleet.delete("triage-bot").deleted is True
        assert fleet.delete("wf_1", surface="workspace").deleted is True


def test_retries_errors_and_secret_redaction(fleet_server):
    base_url, _ = fleet_server
    secret = "sk-py-top-secret-token/42"
    fleet = FleetClient(url=base_url, api_key=secret, max_retries=2, retry_base_delay=0.005)

    # Idempotent GET retries twice and succeeds
    assert fleet.get("flaky-get").id == "flaky-get"

    # Keyed POST retries on 429 and succeeds
    assert fleet.invoke("flaky-post", "hello", async_run=True, idempotency_key="py-retry-1").id == "run_keyed_ok"

    # Unkeyed POST does NOT retry on 429
    with pytest.raises(FleetError) as rate_exc:
        fleet.invoke("flaky-post", "hello", async_run=True)
    assert rate_exc.value.status == 429

    # Redirect refused
    with pytest.raises(FleetError) as redir_exc:
        fleet.get("redirect-me")
    assert redir_exc.value.code == "redirect_refused"

    # Typed error subclasses
    with pytest.raises(FleetBudgetError):
        fleet.get("budget-hit")
    with pytest.raises(FleetConflictError):
        fleet.get("conflict-hit")
    with pytest.raises(FleetNotFoundError):
        fleet.get("does-not-exist")

    # Secret masking in message and details
    with pytest.raises(FleetAuthError) as auth_exc:
        fleet.get("echo-secret")
    assert secret not in str(auth_exc.value)
    assert "[redacted]" in str(auth_exc.value)
    assert secret not in json.dumps(auth_exc.value.details or {})


def test_async_fleet_client_and_client_property_wiring(fleet_server):
    base_url, _ = fleet_server

    # Sync Client.fleet property
    sync_client = omega_client.connect(base_url, "py-prop-token")
    assert isinstance(sync_client.fleet, FleetClient)
    assert sync_client.fleet.list()[0].name == "triage-bot"

    async def run_async() -> None:
        # AsyncClient.fleet property
        async with async_connect(base_url, "py-async-prop-token") as ac:
            assert isinstance(ac.fleet, AsyncFleetClient)
            agents = await ac.fleet.list()
            assert agents[0].name == "triage-bot"

        async with AsyncFleetClient(url=base_url, api_key="py-async-key", retry_base_delay=0.005) as afleet:
            assert afleet.fleet is afleet
            ws_run = await afleet.invoke("wf_1", "async work", surface="workspace")
            assert ws_run.id == "conv_1"

            # Native async for SSE streaming
            collected = []
            async with afleet.stream("triage-bot", "stream-test") as stream:
                async for ev in stream:
                    collected.append(ev)
                assert stream.run_id == "run_sse_1"
                assert stream.last_event_id == "ev_3"
            assert "".join(e.text for e in collected if e.text) == "hello world"
            assert collected[-1].terminal is True

            # Async rewind, approvals, triggers, schedules, budgets
            forked = await afleet.rewind("conv_1", step=2)
            assert forked.up_to_message_id == "m_2"
            assert (await afleet.approve("ap_1", reason="lgtm")).decision == "approve"
            rcpt = await afleet.triggers.fire(
                "trg_1",
                {"async": True},
                secret=_TEST_HEX_KEY,
                event_id="evt_async_1",
                timestamp=1733184000,
            )
            assert rcpt.id == "rcpt_1"
            assert (await afleet.schedules.run_now("sch_1")).conversation_id == "conv_sch"
            assert (await afleet.budgets.set({"dailyLimitUsd": 60.0})).revision == "rev_2"

    asyncio.run(run_async())


def test_env_defaults_validation_and_early_stream_close(fleet_server, monkeypatch):
    base_url, _ = fleet_server
    monkeypatch.setenv("OMEGA_CONSOLE_URL", base_url)
    monkeypatch.setenv("OMEGA_API_KEY", "env-fleet-key")

    with FleetClient() as fleet:
        assert fleet.url == base_url
        assert fleet.list()[0].name == "triage-bot"

        # Early close during SSE stream
        stream = fleet.stream("triage-bot", "stream-test")
        it = iter(stream)
        first = next(it)
        assert first.id == "ev_1"
        stream.close()

    with pytest.raises(FleetError) as bad_url:
        FleetClient(url="ftp://invalid.local")
    assert bad_url.value.code == "invalid_url"

    with pytest.raises(FleetError) as bad_mode:
        FleetClient(url=base_url, mode="bogus")
    assert bad_mode.value.code == "invalid_request"

    # Rewind requires step / up_to_message_id / checkpoint_id
    with pytest.raises(FleetError) as bad_rw:
        FleetClient(url=base_url).rewind("conv_1")
    assert bad_rw.value.code == "invalid_request"



def _start_manifest_server(os_status: int, os_body: bytes, content_type: str = "application/json"):
    requests_seen = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def do_GET(self):
            path_only = self.path.split("?", 1)[0]
            requests_seen.append(f"GET {path_only}")
            if path_only.startswith("/os/"):
                self.send_response(os_status)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(os_body)))
                self.end_headers()
                self.wfile.write(os_body)
                return
            if path_only == "/workspace/workforce":
                payload = json.dumps({"agents": [{"id": "ag_ws_1", "name": "py-fallback-agent", "status": "active"}]}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return
            if path_only == "/workspace/conversations/run_1/events":
                payload = b'id: ev_py_fb\nevent: done\ndata: {"status":"succeeded"}\n\n'
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return
            payload = json.dumps({"error": {"code": "not_found", "message": "not found"}}).encode()
            self.send_response(404)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    return f"http://127.0.0.1:{srv.server_port}", requests_seen, srv


def test_route_not_in_manifest_403_falls_back_and_preserves_404_405_501():
    cases = [
        (403, json.dumps({"error": {"code": "route_not_in_manifest", "message": "denied"}}).encode()),
        (403, json.dumps({"code": "route_not_in_manifest", "message": "denied"}).encode()),
        (403, json.dumps({"error": "route_not_allowed", "reason": "route_not_in_manifest"}).encode()),
        (404, json.dumps({"error": {"code": "not_found", "message": "missing"}}).encode()),
        (405, json.dumps({"error": {"code": "method_not_allowed", "message": "no"}}).encode()),
        (501, json.dumps({"error": {"code": "not_implemented", "message": "no"}}).encode()),
    ]
    for status, body in cases:
        url, seen, srv = _start_manifest_server(status, body)
        try:
            with FleetClient(url=url, api_key="test-key") as fleet:
                agents = fleet.list()
                assert len(agents) == 1
                assert agents[0].name == "py-fallback-agent"
                assert seen == ["GET /os/agents", "GET /workspace/workforce"]
        finally:
            srv.shutdown()
            srv.server_close()

    url, seen, srv = _start_manifest_server(
        403,
        json.dumps({"error": {"code": "route_not_in_manifest", "message": "denied"}}).encode(),
    )
    try:
        with FleetClient(url=url, api_key="test-key") as fleet:
            events = list(fleet.stream("agent-1", run_id="run_1"))
            assert len(events) == 1
            assert events[0].id == "ev_py_fb"
            assert seen == [
                "GET /os/agents/agent-1/runs/run_1/events",
                "GET /workspace/conversations/run_1/events",
            ]
    finally:
        srv.shutdown()
        srv.server_close()


def test_generic_or_rbac_403_fails_closed_without_fallback():
    cases = [
        (403, json.dumps({"error": {"code": "forbidden", "message": "Access denied"}}).encode(), "application/json"),
        (403, json.dumps({"error": {"code": "org_not_permitted", "message": "Org denied"}}).encode(), "application/json"),
        (403, json.dumps({"error": {"code": "insufficient_scope", "message": "Missing scope"}}).encode(), "application/json"),
        (403, json.dumps({"error": {"code": "unauthorized", "message": "Unauthorized"}}).encode(), "application/json"),
        (403, json.dumps({"error": {"code": "forbidden", "message": "route_not_in_manifest"}}).encode(), "application/json"),
        (403, b"route_not_in_manifest", "text/plain"),
    ]
    for status, body, ctype in cases:
        url, seen, srv = _start_manifest_server(status, body, ctype)
        try:
            with FleetClient(url=url, api_key="test-key") as fleet:
                with pytest.raises(FleetError) as exc_info:
                    fleet.list()
                assert exc_info.value.status == 403
                assert seen == ["GET /os/agents"]
        finally:
            srv.shutdown()
            srv.server_close()

    url, seen, srv = _start_manifest_server(
        403,
        json.dumps({"error": {"code": "insufficient_scope", "message": "Missing scope"}}).encode(),
    )
    try:
        with FleetClient(url=url, api_key="test-key") as fleet:
            with pytest.raises(FleetError) as exc_info:
                list(fleet.stream("agent-1", run_id="run_1"))
            assert exc_info.value.status == 403
            assert exc_info.value.code == "insufficient_scope"
            assert seen == ["GET /os/agents/agent-1/runs/run_1/events"]
    finally:
        srv.shutdown()
        srv.server_close()
