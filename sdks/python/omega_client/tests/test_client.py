"""Stdlib remote-client contracts against a deterministic loopback HTTP fixture.

This is a protocol simulation, not a native or hosted-agent acceptance test.
Run only in the assigned cloud test environment. No model or external API is used.
The optional JavaScript comparison imports only the built public SDK facade.
"""

import argparse
from collections import deque
from dataclasses import dataclass, field
import importlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import subprocess
import sys
import threading
import traceback
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote, urlsplit


HERE = Path(__file__).resolve().parent
SRC = HERE.parent / "src"
ROOT = HERE.parents[3]
# -I deliberately excludes cwd; only this checkout's implementation is admitted.
sys.path.insert(0, str(SRC))
sys.dont_write_bytecode = True
TOKEN = 'synthetic+loopback/token="only"'
BASE_PATH = "/team"
NEXT_STEP_401 = "Pass the bearer token this server was started with: connect(url, token=...)."


def refused_token(call, code="unauthorized"):
    """The sentence a 401 gives, as the TypeScript client words it: the method and route sent, the wire code, the next step."""
    route = call["path"].removeprefix(BASE_PATH)
    return f"The agent server refused the token for {call['method']} {route} (401 {code}). {NEXT_STEP_401}"
RUN_BODY = {"entry": "echo", "input": "hello"}
JS_ORACLE = "--js-oracle" in sys.argv


def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def run_record(run_id="r1", status="succeeded", **extra):
    return {"id": run_id, "status": status, "threadId": None,
            "entryId": "echo", "output": None, **extra}


def frame(event="message", data=None, event_id=None):
    prefix = "" if event_id is None else f"id: {event_id}\n"
    return f"{prefix}event: {event}\ndata: {compact(data)}\n\n".encode()


END = frame("studio.end", {"kind": "studio.end", "runId": "r1", "status": "succeeded"})


@dataclass
class Reply:
    status: int = 200
    body: bytes = b""
    headers: dict = field(default_factory=dict)
    chunks: tuple = ()
    declared_length: object = None
    disconnect: bool = False
    stall: bool = False
    stall_before_headers: bool = False


def json_reply(value, status=200, **headers):
    return Reply(status, compact(value).encode(), {"Content-Type": "application/json", **headers})


def sse_reply(body=b"", **kwargs):
    return Reply(body=body, headers={"Content-Type": "text/event-stream"}, **kwargs)


class Fixture:
    """An ephemeral 127.0.0.1 server; records the actual wire, not client mocks."""

    def __init__(self, replies=None, responder=None):
        self.calls = []
        self.errors = []
        self.replies = deque(replies or [])
        self.responder = responder
        self.stop = threading.Event()
        self.peer_closed = threading.Event()
        self.lock = threading.Lock()
        owner = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *_args):
                pass

            def handle_request(self):
                try:
                    raw = self.rfile.read(int(self.headers.get("content-length", "0")))
                    call = {"method": self.command, "path": self.path,
                            "headers": {key.lower(): value for key, value in self.headers.items()},
                            "body": json.loads(raw) if raw else None,
                            "has_body": bool(raw)}
                    with owner.lock:
                        owner.calls.append(call)
                        reply = (owner.responder(call) if owner.responder else
                                 owner.replies.popleft() if owner.replies else
                                 json_reply({"error": {"code": "fixture_exhausted"}}, 598))
                    if reply.disconnect:
                        self.connection.shutdown(socket.SHUT_RDWR)
                        self.close_connection = True
                        return
                    if reply.stall_before_headers:
                        owner.stop.wait(3)
                    self.send_response(reply.status)
                    for key, value in reply.headers.items():
                        self.send_header(key, value)
                    self.send_header("Connection", "close")
                    if not reply.stall:
                        size = sum(map(len, reply.chunks)) if reply.chunks else len(reply.body)
                        self.send_header("Content-Length", str(size if reply.declared_length is None else reply.declared_length))
                    self.end_headers()
                    for chunk in reply.chunks or (reply.body,):
                        self.wfile.write(chunk)
                        self.wfile.flush()
                    if reply.stall:
                        # EOF from the peer proves close/terminal events dispose
                        # of the socket, rather than merely stop yielding parts.
                        self.connection.settimeout(3)
                        try:
                            if self.connection.recv(1) == b"":
                                owner.peer_closed.set()
                        except socket.timeout:
                            pass
                    self.close_connection = True
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                    owner.peer_closed.set()
                except Exception as error:
                    owner.errors.append(error)
                    self.close_connection = True

            do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = handle_request

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.thread = threading.Thread(target=self.server.serve_forever,
                                       kwargs={"poll_interval": 0.01}, daemon=True)
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.server.server_port}{BASE_PATH}"

    def close(self):
        self.stop.set()
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        if self.errors:
            raise AssertionError(f"Loopback fixture failed: {self.errors!r}")


def workflow_responder():
    """Scripted two-turn state and messages/updates/values; no agent runtime."""
    turns = []

    def respond(call):
        path = urlsplit(call["path"]).path
        method = call["method"]
        if path == BASE_PATH + "/studio/v1/info":
            return json_reply({"protocol": "omega-studio/1", "ready": True})
        if path == BASE_PATH + "/studio/v1/entries":
            return json_reply({"entries": [{"id": "echo", "name": "Echo", "status": "ready"}]})
        if path in (BASE_PATH + "/ready", BASE_PATH + "/health"):
            return json_reply({"ok": True})
        if path == BASE_PATH + "/studio/v1/threads" and method == "POST":
            return json_reply({"id": "t1", "entryId": "echo"}, 201)
        if path == BASE_PATH + "/studio/v1/threads/t1/runs" and method == "POST":
            turns.append(call["body"]["input"])
            result = run_record(f"r{len(turns)}", threadId="t1", output={"turns": list(turns)})
            return json_reply(result)
        if path == BASE_PATH + "/studio/v1/threads/t1/state":
            return json_reply({"threadId": "t1", "values": {"turns": list(turns)}})
        if path == BASE_PATH + "/studio/v1/runs" and method == "POST":
            result = run_record("r1", "running")
            return json_reply(result, 202)
        if path == BASE_PATH + "/studio/v1/runs/r1/stream":
            return sse_reply(
                frame("messages", {"mode": "messages", "runId": "r1", "seq": 1,
                                   "ns": [], "data": {"text": "Hello café"}}, "1") +
                frame("updates", {"mode": "updates", "runId": "r1", "seq": 2,
                                  "ns": [], "data": {"answer": "Hello café"}}, "2") +
                frame("values", {"mode": "values", "runId": "r1", "seq": 3,
                                 "ns": [], "data": {"values": {"answer": "Hello café"}}}, "3") + END)
        return json_reply({"error": {"code": "unexpected_fixture_route"}}, 404)

    return respond


def canonical_calls(calls):
    """Ignore transport defaults and query ordering, retain protocol semantics."""
    header_names = ("authorization", "accept", "content-type", "prefer",
                    "idempotency-key", "last-event-id", "cookie")
    return [{"method": call["method"], "path": urlsplit(call["path"]).path,
             "query": parse_qs(urlsplit(call["path"]).query, keep_blank_values=True),
             "body": call["body"], "has_body": call["has_body"],
             "headers": {name: call["headers"].get(name) for name in header_names}}
            for call in calls]


class RemoteClientTests(unittest.TestCase):
    def setUp(self):
        # Only an absent package or absent/noncallable public connect becomes an
        # explicit assertion. Import errors inside a real implementation propagate.
        spec = importlib.util.find_spec("omega_client")
        self.assertIsNotNone(spec, "omega_client.connect must be implemented in the sibling src directory")
        locations = list(spec.submodule_search_locations or [])
        if spec.origin:
            locations.append(spec.origin)
        self.assertTrue(any(SRC.resolve() in Path(path).resolve().parents for path in locations),
                        "Tests must load this checkout's omega_client, not an installed package")
        module = importlib.import_module("omega_client")
        self.assertTrue(callable(getattr(module, "connect", None)), "omega_client.connect must be callable")
        self.connect = module.connect
        self.error_type = getattr(module, "RemoteAgentError", None)
        self.assertTrue(isinstance(self.error_type, type) and issubclass(self.error_type, Exception),
                        "omega_client.RemoteAgentError must be an exception class")

    def fixture(self, replies=None, responder=None):
        server = Fixture(replies, responder)
        self.addCleanup(server.close)
        return server

    def client(self, server):
        return self.connect(server.url, TOKEN, timeout=0.5)

    def stream(self, client, run_id="r1", **options):
        stream = client.runs.join_stream(run_id, reconnect_delay=0,
                                         idle_timeout=0.5, **options)
        self.addCleanup(stream.close)
        return stream

    def error(self, operation, code, status=None):
        with self.assertRaises(self.error_type) as caught:
            operation()
        error = caught.exception
        self.assertEqual(error.code, code)
        self.assertEqual(error.status, status)
        return error

    def masked(self, error):
        text = "\n".join((str(error), repr(error), json.dumps(vars(error), default=repr),
                          "".join(traceback.format_exception(type(error), error, error.__traceback__))))
        for spelling in (TOKEN, quote(TOKEN, safe=""), json.dumps(TOKEN)[1:-1]):
            self.assertNotIn(spelling, text)

    def wire(self, server, expected):
        self.assertEqual([(call["method"], call["path"]) for call in server.calls],
                         [(method, BASE_PATH + path) for method, path in expected])
        for call in server.calls:
            self.assertEqual(call["headers"].get("authorization"), "Bearer " + TOKEN)
            self.assertNotIn("cookie", call["headers"])
            self.assertNotIn(TOKEN, call["path"])
            self.assertNotIn(quote(TOKEN, safe=""), call["path"])

    def test_connect_is_lazy_and_preserves_base_path(self):
        server = self.fixture([json_reply({"ok": True}, **{"Set-Cookie": "session=synthetic"}),
                               json_reply({"ok": True})])
        client = self.connect(server.url + "///", TOKEN)
        self.assertEqual(server.calls, [])
        self.assertEqual(client.info(), {"ok": True})
        self.assertEqual(client.info(), {"ok": True})
        self.wire(server, [("GET", "/studio/v1/info")] * 2)
        self.assertTrue(all(call["headers"].get("accept") == "application/json" for call in server.calls))

    def test_info_entries_readiness_and_health(self):
        server = self.fixture(responder=workflow_responder())
        client = self.client(server)
        self.assertEqual(client.info(), {"protocol": "omega-studio/1", "ready": True})
        self.assertEqual(client.entries(), {"entries": [{"id": "echo", "name": "Echo", "status": "ready"}]})
        self.assertEqual(client.request("GET", "/ready"), {"ok": True})
        self.assertEqual(client.request("GET", "/health"), {"ok": True})
        self.wire(server, [("GET", path) for path in ("/studio/v1/info", "/studio/v1/entries", "/ready", "/health")])

    def test_thread_create_get_update_delete_routes(self):
        server = self.fixture(responder=lambda _call: json_reply({"id": "t1"}, 201))
        client = self.client(server)
        body = {"entryId": "echo", "name": "Ticket", "metadata": {"team": "a"}}
        self.assertEqual(client.threads.create(body, idempotency_key="thread-key"), {"id": "t1"})
        client.threads.create()
        client.threads.get("t /?#é")
        client.threads.update("t /?#é", {"name": "Renamed"})
        client.threads.delete("t /?#é")
        escaped = quote("t /?#é", safe="")
        self.wire(server, [("POST", "/studio/v1/threads"), ("POST", "/studio/v1/threads"),
                           ("GET", f"/studio/v1/threads/{escaped}"),
                           ("PATCH", f"/studio/v1/threads/{escaped}"),
                           ("DELETE", f"/studio/v1/threads/{escaped}")])
        self.assertEqual([call["body"] for call in server.calls], [body, {}, None, {"name": "Renamed"}, None])
        self.assertEqual(server.calls[0]["headers"].get("idempotency-key"), "thread-key")
        self.assertEqual(server.calls[0]["headers"].get("content-type"), "application/json")
        self.assertFalse(server.calls[-1]["has_body"])

    def test_thread_filters_state_history_and_copy(self):
        server = self.fixture(responder=lambda _call: json_reply({"ok": True}))
        threads = self.client(server).threads
        threads.list(search="ticket /", entry="echo", status="busy", metadata={"team": "a"},
                     sort="name", order="asc", limit=5, offset=0)
        threads.list()
        threads.state("t/1")
        threads.history("t/1", limit=2, before="c /1")
        threads.history("t/1")
        threads.copy("t/1", {"name": "Copy"})
        threads.copy("t/1")
        calls = canonical_calls(server.calls)
        self.assertEqual(calls[0]["query"], {"search": ["ticket /"], "entry": ["echo"], "status": ["busy"],
                         "metadata": ['{"team":"a"}'], "sort": ["name"], "order": ["asc"], "limit": ["5"], "offset": ["0"]})
        self.assertEqual(calls[1]["query"], {})
        self.assertEqual(calls[3]["query"], {"limit": ["2"], "before": ["c /1"]})
        self.assertEqual(calls[4]["query"], {})
        self.assertEqual([(call["method"], call["path"]) for call in calls], [
            ("GET", BASE_PATH + "/studio/v1/threads"), ("GET", BASE_PATH + "/studio/v1/threads"),
            ("GET", BASE_PATH + "/studio/v1/threads/t%2F1/state"),
            ("GET", BASE_PATH + "/studio/v1/threads/t%2F1/history"),
            ("GET", BASE_PATH + "/studio/v1/threads/t%2F1/history"),
            ("POST", BASE_PATH + "/studio/v1/threads/t%2F1/copy"),
            ("POST", BASE_PATH + "/studio/v1/threads/t%2F1/copy")])
        self.assertEqual([call["body"] for call in calls], [None] * 5 + [{"name": "Copy"}, {}])

    def test_run_create_read_list_join_cancel_and_state_routes(self):
        server = self.fixture(responder=lambda _call: json_reply(run_record("r/1", "running"), 202))
        runs = self.client(server).runs
        body = {**RUN_BODY, "preset": {"id": "p1", "version": 2}, "multitaskStrategy": "enqueue"}
        self.assertEqual(runs.create(body)["status"], "running")
        runs.create(body, thread_id="t/1", idempotency_key="run-key")
        runs.get("r/1")
        runs.list()
        runs.list(thread_id="t/1")
        runs.join("r/1")
        runs.cancel("r/1")
        runs.cancel("r/1", action="rollback")
        runs.state("r/1")
        self.wire(server, [("POST", "/studio/v1/runs"), ("POST", "/studio/v1/threads/t%2F1/runs"),
                           ("GET", "/studio/v1/runs/r%2F1"), ("GET", "/studio/v1/runs"),
                           ("GET", "/studio/v1/threads/t%2F1/runs"), ("GET", "/studio/v1/runs/r%2F1/join"),
                           ("POST", "/studio/v1/runs/r%2F1/cancel"),
                           ("POST", "/studio/v1/runs/r%2F1/cancel?action=rollback"), ("GET", "/studio/v1/runs/r%2F1/state")])
        self.assertEqual([call["headers"].get("prefer") for call in server.calls], ["respond-async"] * 2 + [None] * 3 + ["respond-early"] + [None] * 3)
        self.assertEqual([call["body"] for call in server.calls], [body, body, None, None, None, None, {}, {}, None])
        self.assertEqual(server.calls[1]["headers"].get("idempotency-key"), "run-key")

    def test_wait_joins_queued_and_running_and_asks_for_the_early_head(self):
        for status in ("queued", "running"):
            with self.subTest(status=status):
                ended = run_record("r/1", output="finished")
                server = self.fixture([json_reply(run_record("r/1", status), 202), json_reply(ended)])
                result = self.client(server).runs.wait(RUN_BODY, thread_id="t/1", idempotency_key="wait-key")
                self.assertEqual(result, ended)
                self.wire(server, [("POST", "/studio/v1/threads/t%2F1/runs"), ("GET", "/studio/v1/runs/r%2F1/join")])
                self.assertEqual(server.calls[0]["body"], RUN_BODY)
                self.assertEqual(server.calls[0]["headers"].get("prefer"), "respond-early")
                self.assertEqual(server.calls[0]["headers"].get("idempotency-key"), "wait-key")

    def test_wait_returns_settled_run_without_join(self):
        for status in ("succeeded", "failed", "cancelled"):
            with self.subTest(status=status):
                settled = run_record(status=status, output="settled")
                server = self.fixture([json_reply(settled)])
                self.assertEqual(self.client(server).runs.wait(RUN_BODY), settled)
                self.wire(server, [("POST", "/studio/v1/runs")])
                self.assertEqual(server.calls[0]["headers"].get("prefer"), "respond-early")

    def test_same_thread_two_turn_state(self):
        server = self.fixture(responder=workflow_responder())
        client = self.client(server)
        thread = client.threads.create({"entryId": "echo"})
        first = client.runs.wait({"input": "remember blue"}, thread_id=thread["id"])
        second = client.runs.wait({"input": "recall color"}, thread_id=thread["id"])
        self.assertEqual(first["output"], {"turns": ["remember blue"]})
        self.assertEqual(second["output"], {"turns": ["remember blue", "recall color"]})
        self.assertEqual([first["threadId"], second["threadId"]], ["t1", "t1"])
        self.assertEqual(client.threads.state(thread["id"]),
                         {"threadId": "t1", "values": {"turns": ["remember blue", "recall color"]}})
        self.wire(server, [("POST", "/studio/v1/threads"), ("POST", "/studio/v1/threads/t1/runs"),
                           ("POST", "/studio/v1/threads/t1/runs"), ("GET", "/studio/v1/threads/t1/state")])

    def test_request_json_null_empty_response_and_own_authorization(self):
        server = self.fixture([json_reply({"ok": True}), json_reply(None), Reply(204)])
        client = self.client(server)
        self.assertEqual(client.request("PUT", "/custom", body={"before": ["review"]},
                                        headers={"Authorization": "Bearer " + TOKEN, "x-test": "yes"}), {"ok": True})
        self.assertIsNone(client.request("POST", "/custom", body=None))
        self.assertIsNone(client.request("DELETE", "/custom"))
        self.error(lambda: client.request("GET", "/custom", headers={"Authorization": "Bearer other"}), "invalid_request")
        self.wire(server, [("PUT", "/custom"), ("POST", "/custom"), ("DELETE", "/custom")])
        self.assertEqual([call["has_body"] for call in server.calls], [True, True, False])
        self.assertEqual(server.calls[0]["body"], {"before": ["review"]})
        self.assertEqual(server.calls[0]["headers"].get("x-test"), "yes")

    def test_request_rejects_nonlocal_paths_before_sending(self):
        server = self.fixture()
        client = self.client(server)
        for path in ("", "studio/v1/info", "//127.0.0.1/escape", "http://127.0.0.1/escape"):
            with self.subTest(path=path):
                self.error(lambda: client.request("GET", path), "invalid_request")
        self.assertEqual(server.calls, [])

    def test_invalid_urls_rejected_without_echo(self):
        server = self.fixture()
        urls = ["ftp://127.0.0.1/url-synthetic", "127.0.0.1", 42,
                server.url.replace("http://", "http://user:url-synthetic@"),
                server.url + "?key=url-synthetic", server.url + "#url-synthetic"]
        for url in urls:
            with self.subTest(kind=type(url).__name__):
                error = self.error(lambda: self.connect(url, TOKEN), "invalid_url")
                self.assertNotIn("url-synthetic", str(error))
                self.masked(error)
        self.assertEqual(server.calls, [])

    def test_invalid_tokens_rejected_without_echo(self):
        server = self.fixture()
        for token in (None, "", "   ", TOKEN + "\n", TOKEN + " x", "synthetic-é",
                      "sha256:" + "ab" * 32, "sha256:" + "AB" * 32):
            with self.subTest(kind=type(token).__name__):
                error = self.error(lambda: self.connect(server.url, token), "invalid_token")
                if token and token.strip():
                    self.assertNotIn(token, str(error))
                self.masked(error)
        self.connect(server.url, "sha256:synthetic-not-a-digest")
        self.assertEqual(server.calls, [])

    def test_redirects_never_reach_second_server(self):
        target = self.fixture(responder=lambda _call: json_reply({"leaked": True}))
        for operation, status in (("get", 302), ("post", 308), ("stream", 307)):
            with self.subTest(operation=operation):
                server = self.fixture([Reply(status, headers={"Location": target.url + "/redirect-target"})])
                client = self.client(server)
                action = {"get": client.info, "post": lambda: client.runs.create(RUN_BODY),
                          "stream": lambda: list(self.stream(client))}[operation]
                error = self.error(action, "redirect_refused", status)
                self.assertEqual(len(server.calls), 1)
                self.assertEqual(target.calls, [])
                self.assertNotIn(target.url, str(error))
                self.assertNotIn(server.url, str(error))
                self.masked(error)

    def test_typed_http_errors_and_invalid_json(self):
        server = self.fixture([
            json_reply({"error": {"code": "thread_not_found", "message": "thread gone was not found",
                                  "details": {"threadId": "gone"}}}, 404),
            json_reply({}, 401), Reply(502, b"<html>Bad gateway</html>"),
            Reply(200, b"not-json-" + TOKEN.encode())])
        client = self.client(server)
        error = self.error(lambda: client.threads.get("gone"), "thread_not_found", 404)
        self.assertEqual(error.details, {"threadId": "gone"})
        self.assertIn("thread gone was not found", str(error))
        self.masked(self.error(client.info, "unauthorized", 401))
        self.masked(self.error(client.entries, "http_502", 502))
        self.masked(self.error(lambda: client.runs.get(TOKEN), "invalid_response", 200))
        self.assertEqual(len(server.calls), 4)

    def test_rate_limit_error_exposes_retry_after_seconds(self):
        server = self.fixture([
            json_reply({"error": {"code": "server_overloaded", "message": "try later"}}, 429, **{"Retry-After": "7"}),
            json_reply({"error": {"code": "server_overloaded", "message": "try later"}}, 429, **{"Retry-After": "not-a-delay"}),
        ])
        first = self.error(self.client(server).info, "server_overloaded", 429)
        self.assertEqual(type(first).__name__, "RateLimitError")
        self.assertEqual(first.retry_after, 7.0)
        self.assertEqual(first.response.retry_after, 7.0)
        second = self.error(self.client(server).info, "server_overloaded", 429)
        self.assertIsNone(second.retry_after)
        self.assertEqual(len(server.calls), 2)

    def test_http_error_masks_raw_encoded_and_json_escaped_token(self):
        encoded = quote(TOKEN, safe="")
        server = self.fixture([json_reply({"error": {"code": "invalid_request",
            "message": f"bad {TOKEN} ({encoded}) {json.dumps(TOKEN)[1:-1]}",
            "details": {"token": TOKEN, "nested": [{"echo": "Bearer " + TOKEN, "encoded": encoded}]}}}, 400)])
        error = self.error(self.client(server).info, "invalid_request", 400)
        self.masked(error)
        self.assertIn("[redacted]", str(error))
        self.assertEqual(error.details["token"], "[redacted]")

    def test_lowercase_percent_encoded_token_is_masked(self):
        encoded = quote(TOKEN, safe="").lower()
        server = self.fixture([json_reply({"error": {"code": "invalid_request", "message": encoded,
                                                   "details": {"echo": encoded}}}, 400)])
        error = self.error(self.client(server).info, "invalid_request", 400)
        self.assertNotIn(encoded, str(error))
        self.assertEqual(error.details["echo"], "[redacted]")

    def test_network_failure_is_typed_and_masks_request_path(self):
        server = self.fixture([Reply(disconnect=True)])
        client = self.client(server)
        error = self.error(lambda: client.request("GET", "/lost/" + quote(TOKEN, safe="")), "network_error")
        self.masked(error)
        self.assertEqual(len(server.calls), 1)

    def test_mutations_are_never_automatically_retried(self):
        for kind in ("create", "update", "cancel"):
            for failure in ("http", "disconnect", "truncated_body"):
                with self.subTest(kind=kind, failure=failure):
                    reply = {"http": json_reply({}, 503), "disconnect": Reply(disconnect=True),
                             "truncated_body": Reply(200, b'{"id":', declared_length=100)}[failure]
                    server = self.fixture([reply, json_reply(run_record())])
                    client = self.client(server)
                    action = {"create": lambda: client.runs.create(RUN_BODY, idempotency_key="no-retry"),
                              "update": lambda: client.threads.update("t1", {"name": "changed"}),
                              "cancel": lambda: client.runs.cancel("r1")}[kind]
                    self.error(action, "http_503" if failure == "http" else "network_error",
                               503 if failure == "http" else None)
                    self.assertEqual(len(server.calls), 1)

    def test_messages_updates_values_stream_and_created_run(self):
        server = self.fixture(responder=workflow_responder())
        stream = self.client(server).runs.stream(RUN_BODY, idempotency_key="stream-key",
            stream_mode=["messages", "updates", "values"], reconnect_delay=0, idle_timeout=0.5)
        self.addCleanup(stream.close)
        self.assertEqual(server.calls, [])
        parts = list(stream)
        self.assertEqual(stream.run, run_record("r1", "running"))
        self.assertEqual([part["event"] for part in parts], ["messages", "updates", "values", "studio.end"])
        self.assertEqual(parts[0]["data"]["data"]["text"], "Hello café")
        self.assertEqual(parts[1]["data"]["data"], {"answer": "Hello café"})
        self.assertEqual(parts[2]["data"]["data"]["values"], {"answer": "Hello café"})
        self.assertEqual([part["id"] for part in parts], ["1", "2", "3", None])
        self.assertEqual(stream.last_event_id, "3")
        self.wire(server, [("POST", "/studio/v1/runs"),
                           ("GET", "/studio/v1/runs/r1/stream?streamMode=messages,updates,values")])
        self.assertEqual(server.calls[0]["headers"].get("prefer"), "respond-async")
        self.assertEqual(server.calls[0]["headers"].get("idempotency-key"), "stream-key")
        self.assertEqual(server.calls[1]["headers"].get("accept"), "text/event-stream")

    def test_join_stream_modes_subgraphs_and_initial_cursor(self):
        server = self.fixture([sse_reply(END)] * 3)
        client = self.client(server)
        list(self.stream(client, "r /1"))
        list(self.stream(client, "r1", stream_mode="messages", subgraphs=False, last_event_id="5"))
        list(self.stream(client, "r1", subgraphs=False))
        self.wire(server, [("GET", "/studio/v1/runs/r%20%2F1/stream"),
                           ("GET", "/studio/v1/runs/r1/stream?streamMode=messages&subgraphs=false"),
                           ("GET", "/studio/v1/runs/r1/stream")])
        self.assertEqual([call["headers"].get("last-event-id") for call in server.calls], [None, "5", None])

    def test_sse_multiline_crlf_comments_and_split_utf8(self):
        body = (b'id: 1\r\nevent: values\r\ndata: {"x":\r\ndata: 1}\r\n\r\n: hb\n\n'
                + 'id: 2\ndata: café\n\n'.encode() + b'event: ignored\n\n' + END)
        server = self.fixture([sse_reply(chunks=tuple(bytes([byte]) for byte in body))])
        parts = list(self.stream(self.client(server)))
        self.assertEqual(parts, [{"event": "values", "id": "1", "data": {"x": 1}},
                                {"event": "message", "id": "2", "data": "café"},
                                {"event": "studio.end", "id": None,
                                 "data": {"kind": "studio.end", "runId": "r1", "status": "succeeded"}}])
        self.assertEqual(len(server.calls), 1)

    def test_stream_resume_uses_cursor_without_duplicate_post(self):
        server = self.fixture([json_reply(run_record("r1", "running"), 202),
                               sse_reply(frame("values", {"n": 1}, "1") + frame("values", {"n": 2}, "2")),
                               sse_reply(frame("values", {"n": 3}, "3") + END)])
        stream = self.client(server).runs.stream(RUN_BODY, thread_id="t/1", idempotency_key="once",
            last_event_id="0", max_reconnects=2, reconnect_delay=0, idle_timeout=0.5)
        self.addCleanup(stream.close)
        self.assertEqual([part["id"] for part in stream], ["1", "2", "3", None])
        self.assertEqual(stream.last_event_id, "3")
        self.wire(server, [("POST", "/studio/v1/threads/t%2F1/runs"),
                           ("GET", "/studio/v1/runs/r1/stream"), ("GET", "/studio/v1/runs/r1/stream")])
        self.assertEqual([call["headers"].get("last-event-id") for call in server.calls], [None, "0", "2"])
        self.assertEqual(server.calls[0]["headers"].get("idempotency-key"), "once")

    def test_nul_id_is_ignored_and_empty_id_resets_resume_cursor(self):
        server = self.fixture([
            sse_reply(frame("e", {}, "good") + b'id: bad\x00id\ndata: {}\n\n'),
            sse_reply(b'id:\ndata: {}\n\n'), sse_reply(END)])
        stream = self.stream(self.client(server), max_reconnects=2)
        self.assertEqual([part["id"] for part in stream], ["good", None, "", None])
        self.assertEqual(stream.last_event_id, "")
        self.assertEqual([call["headers"].get("last-event-id") for call in server.calls], [None, "good", ""])

    def test_run_end_is_yielded_once_and_discards_later_frames(self):
        server = self.fixture([sse_reply(END + frame("values", {"late": True}, "9"), stall=True)])
        stream = self.stream(self.client(server))
        self.assertEqual([part["event"] for part in stream], ["studio.end"])
        self.assertIsNone(stream.last_event_id)
        self.assertEqual(len(server.calls), 1)
        self.assertTrue(server.peer_closed.wait(1), "studio.end must dispose of the open response")

    def test_run_error_is_terminal_typed_and_masked(self):
        server = self.fixture([sse_reply(frame("values", {"ok": True}, "1") +
            frame("studio.error", {"error": "lost " + TOKEN}, "2") + END)])
        stream = self.stream(self.client(server))
        iterator = iter(stream)
        self.assertEqual(next(iterator), {"event": "values", "id": "1", "data": {"ok": True}})
        error = self.error(lambda: next(iterator), "stream_failed")
        self.masked(error)
        self.assertIn("lost", str(error))
        self.assertEqual(stream.last_event_id, "2")
        self.assertEqual(len(server.calls), 1)

    def test_thread_stream_survives_run_end_and_error_then_resumes(self):
        server = self.fixture([
            sse_reply(frame("values", {"runId": "r1"}, "r1:1") + END +
                      frame("studio.error", {"runId": "r1", "error": "synthetic failure"})),
            sse_reply(frame("values", {"runId": "r2"}, "r2:1"))])
        stream = self.client(server).threads.stream("t/1", last_event_id="r0:7",
            max_reconnects=2, reconnect_delay=0, idle_timeout=0.5)
        self.addCleanup(stream.close)
        iterator = iter(stream)
        parts = [next(iterator) for _ in range(4)]
        stream.close()
        self.assertEqual(list(iterator), [])
        self.assertEqual([part["event"] for part in parts], ["values", "studio.end", "studio.error", "values"])
        self.assertEqual(stream.last_event_id, "r2:1")
        self.wire(server, [("GET", "/studio/v1/threads/t%2F1/stream")] * 2)
        self.assertEqual([call["headers"].get("last-event-id") for call in server.calls], ["r0:7", "r1:1"])

    def test_empty_drops_exhaust_finite_reconnect_budget(self):
        server = self.fixture([sse_reply()] * 4)
        stream = self.stream(self.client(server), max_reconnects=3, last_event_id="saved")
        error = self.error(lambda: list(stream), "stream_dropped")
        self.assertEqual(error.details, {"lastEventId": "saved"})
        self.assertEqual(len(server.calls), 4)
        self.assertTrue(all(call["headers"].get("last-event-id") == "saved" for call in server.calls))

    def test_first_stream_http_refusal_is_never_retried(self):
        for status in (404, 502, 503, 504):
            with self.subTest(status=status):
                server = self.fixture([Reply(status, b"not JSON"), sse_reply(END)])
                self.error(lambda: list(self.stream(self.client(server))), f"http_{status}", status)
                self.assertEqual(len(server.calls), 1)

    def test_unreadable_http_error_body_keeps_refusal_terminal(self):
        for status in (401, 503):
            for stalled in (False, True):
                with self.subTest(status=status, stalled=stalled):
                    refusal = Reply(status, b"{", declared_length=100, stall=stalled)
                    server = self.fixture([refusal, sse_reply(END)])
                    code = "unauthorized" if status == 401 else "http_503"
                    self.error(lambda: list(self.stream(self.client(server))), code, status)
                    self.assertEqual(len(server.calls), 1)

    def test_network_reconnect_is_independent_of_masked_error_code(self):
        server = self.fixture([Reply(disconnect=True), sse_reply(END)])
        client = self.connect(server.url, "network", timeout=0.5)
        try:
            parts = list(self.stream(client, max_reconnects=1))
        except self.error_type as error:
            self.fail(f"A transport failure must reconnect despite masked code {error.code!r}")
        self.assertEqual([part["event"] for part in parts], ["studio.end"])
        self.assertEqual(len(server.calls), 2)
        self.assertTrue(all(call["headers"]["authorization"] == "Bearer network" for call in server.calls))

    def test_server_network_error_code_is_not_a_transport_failure(self):
        server = self.fixture([json_reply({"error": {"code": "network_error", "message": "refused"}}, 401),
                               sse_reply(END)])
        self.error(lambda: list(self.stream(self.client(server))), "network_error", 401)
        self.assertEqual(len(server.calls), 1)

    def test_proxy_errors_on_reconnect_count_as_drops(self):
        server = self.fixture([sse_reply(frame("e", {}, "1")), Reply(502), Reply(503), Reply(504),
                               sse_reply(frame("e", {}, "2") + END)])
        stream = self.stream(self.client(server), max_reconnects=4)
        self.assertEqual([part["id"] for part in stream], ["1", "2", None])
        self.assertEqual([call["headers"].get("last-event-id") for call in server.calls], [None, "1", "1", "1", "1"])
        failing = self.fixture([sse_reply(frame("e", {}, "1")), Reply(503), Reply(503)])
        error = self.error(lambda: list(self.stream(self.client(failing), max_reconnects=2)), "stream_dropped")
        self.assertEqual(error.details, {"lastEventId": "1"})
        self.assertEqual(len(failing.calls), 3)

    def test_frames_and_heartbeats_reset_drop_budget(self):
        replies = [sse_reply(frame("e", {"n": n}, str(n)) if n % 2 else b": heartbeat\n\n")
                   for n in range(1, 9)] + [sse_reply(END)]
        server = self.fixture(replies)
        stream = self.stream(self.client(server), max_reconnects=1)
        self.assertEqual([part["id"] for part in stream], ["1", "3", "5", "7", None])
        self.assertEqual(len(server.calls), 9)

    def test_idle_timeout_covers_headers_and_stalled_body(self):
        server = self.fixture([Reply(stall_before_headers=True),
                               sse_reply(frame("e", {}, "1"), stall=True),
                               sse_reply(frame("e", {}, "2") + END)])
        stream = self.client(server).runs.join_stream("r1", reconnect_delay=0,
                                                      idle_timeout=0.15, max_reconnects=3)
        self.addCleanup(stream.close)
        self.assertEqual([part["id"] for part in stream], ["1", "2", None])
        self.assertEqual([call["headers"].get("last-event-id") for call in server.calls], [None, None, "1"])

    def test_close_before_open_and_during_stall_disposes_without_retry(self):
        server = self.fixture([sse_reply(frame("e", {}, "1"), stall=True)])
        client = self.client(server)
        unopened = self.stream(client)
        unopened.close()
        unopened.close()
        self.assertEqual(list(unopened), [])
        self.assertEqual(server.calls, [])
        stream = self.stream(client)
        iterator = iter(stream)
        self.assertEqual(next(iterator)["id"], "1")
        stream.close()
        stream.close()
        self.assertEqual(list(iterator), [])
        self.assertEqual(len(server.calls), 1)
        self.assertTrue(server.peer_closed.wait(1), "close must dispose of the open response")

    def test_stream_is_single_use(self):
        server = self.fixture([sse_reply(END)])
        stream = self.stream(self.client(server))
        self.assertEqual([part["event"] for part in stream], ["studio.end"])
        self.error(lambda: list(stream), "invalid_request")
        self.assertEqual(len(server.calls), 1)

    def test_documented_example_workflow(self):
        path = Path(os.environ.get("OMEGA_CLIENT_EXAMPLE", HERE.parent / "examples" / "connect.py"))
        spec = importlib.util.spec_from_file_location("omega_client_example", path)
        self.assertIsNotNone(spec)
        example = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(example)
        server = self.fixture(responder=workflow_responder())
        client, entries = example.connect_to_deployment(server.url, TOKEN)
        self.assertTrue(all(entry["status"] == "ready" for entry in entries["entries"]))
        thread, first, second, state = example.remember_on_thread(client, entries["entries"][0]["id"])
        self.assertEqual(first["output"], {"turns": ["remember blue"]})
        self.assertEqual(second["output"], {"turns": ["remember blue", "recall color"]})
        self.assertEqual(state["threadId"], thread["id"])
        parts = list(example.read_reply(client, entries["entries"][0]["id"]))
        self.assertEqual([part["event"] for part in parts], ["messages", "updates", "values", "studio.end"])

    @unittest.skipUnless(JS_ORACLE, "Enable --js-oracle for the built public SDK comparison")
    def test_public_javascript_sdk_wire_and_output_parity(self):
        built_sdk = ROOT / "packages/sdk/dist/index.js"
        if not built_sdk.is_file():
            self.skipTest("Public SDK build is absent; independent Python workflow tests still run")
        node = shutil.which("node")
        self.assertIsNotNone(node, "--js-oracle requires Node with the built public SDK")
        python_server = self.fixture(responder=workflow_responder())
        client = self.client(python_server)
        output = {"info": client.info(), "entries": client.entries(),
                  "ready": client.request("GET", "/ready"), "health": client.request("GET", "/health")}
        output["thread"] = client.threads.create({"entryId": "echo"}, idempotency_key="thread-key")
        output["first"] = client.runs.wait({"input": "remember blue"}, thread_id="t1", idempotency_key="turn-1")
        output["second"] = client.runs.wait({"input": "recall color"}, thread_id="t1", idempotency_key="turn-2")
        output["state"] = client.threads.state("t1")
        stream = client.runs.stream(RUN_BODY, idempotency_key="stream-key",
            stream_mode=["messages", "updates", "values"], subgraphs=False, last_event_id="0",
            max_reconnects=2, reconnect_delay=0, idle_timeout=0.5)
        self.addCleanup(stream.close)
        output["parts"] = list(stream)
        output["run"] = stream.run
        output["last_event_id"] = stream.last_event_id
        js_server = self.fixture(responder=workflow_responder())
        completed = subprocess.run([node, str(HERE / "public_sdk_oracle.mjs"), js_server.url],
            cwd=ROOT, input=compact({"token": TOKEN}), text=True, capture_output=True, timeout=10,
            env={"PATH": os.defpath, "NO_PROXY": "127.0.0.1", "no_proxy": "127.0.0.1",
                 "OMEGA_OFFLINE": "1", "OMEGA_NO_UPDATE_CHECK": "1", "OMEGA_FI_TRACING": "off"})
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertEqual(json.loads(completed.stdout), output)
        self.assertEqual(canonical_calls(js_server.calls), canonical_calls(python_server.calls))
        self.assertEqual(output["second"]["output"], {"turns": ["remember blue", "recall color"]})
        self.assertEqual(output["parts"][0]["data"]["data"]["text"], "Hello café")


class JsonResult(unittest.TextTestResult):
    """Keep real unittest failures, including subtests, in one row per case."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.cases = []
        self.rows = {}
        self.previous_alarm = None

    def startTest(self, test):
        super().startTest(test)
        row = {"id": test.id(), "status": "RUNNING", "failuretype": None}
        self.cases.append(row)
        self.rows[test.id()] = row
        if hasattr(signal, "setitimer") and threading.current_thread() is threading.main_thread():
            def expired(_signum, _frame):
                raise AssertionError("Loopback case exceeded its 15 second budget")
            self.previous_alarm = signal.signal(signal.SIGALRM, expired)
            signal.setitimer(signal.ITIMER_REAL, 15)

    def stopTest(self, test):
        if self.previous_alarm is not None:
            signal.setitimer(signal.ITIMER_REAL, 0)
            signal.signal(signal.SIGALRM, self.previous_alarm)
            self.previous_alarm = None
        super().stopTest(test)

    def record(self, test, status, error=None):
        row = self.rows[test.id()]
        row["status"] = status
        if error is not None:
            row["failuretype"] = error[0].__name__

    def addSuccess(self, test):
        super().addSuccess(test)
        self.record(test, "PASS")

    def addFailure(self, test, err):
        super().addFailure(test, err)
        self.record(test, "FAIL", err)

    def addError(self, test, err):
        super().addError(test, err)
        self.record(test, "ERROR", err)

    def addSkip(self, test, reason):
        super().addSkip(test, reason)
        self.record(test, "SKIP")
        self.rows[test.id()]["reason"] = reason

    def addSubTest(self, test, subtest, err):
        super().addSubTest(test, subtest, err)
        if err is not None:
            self.record(test, "FAIL" if issubclass(err[0], test.failureException) else "ERROR", err)
            self.rows[test.id()].setdefault("subtests", []).append(
                {"id": subtest.id(), "failuretype": err[0].__name__})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", required=True, type=Path, help="Absolute JSON output path")
    parser.add_argument("--js-oracle", action="store_true", help="Compare with the built public JavaScript SDK")
    args = parser.parse_args()
    if not args.report.is_absolute():
        parser.error("--report must be an absolute path")
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(RemoteClientTests)
    result = unittest.TextTestRunner(verbosity=2, resultclass=JsonResult).run(suite)
    report = {"evidence": "deterministic-loopback-simulation", "tests_run": result.testsRun,
              "successful": result.wasSuccessful(), "js_oracle_requested": args.js_oracle,
              "counts": {status: sum(case["status"] == status for case in result.cases)
                         for status in ("PASS", "FAIL", "ERROR", "SKIP")}, "cases": result.cases}
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
