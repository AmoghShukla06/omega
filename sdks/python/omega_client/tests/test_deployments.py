"""Stdlib deployment-client contracts against a deterministic loopback fixture.

This is a protocol simulation, not hosted-deployment acceptance evidence.
Run with python3 -I in the assigned remote proof environment only.
"""

import argparse
from collections import deque
from dataclasses import dataclass, field
import importlib
import importlib.util
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
import threading
import time
import traceback
import unittest
from unittest import mock
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import quote
import urllib.request


HERE = Path(__file__).resolve().parent
SRC = HERE.parent / "src"
# -I excludes cwd; admit only this checkout's implementation explicitly.
sys.path.insert(0, str(SRC))
sys.dont_write_bytecode = True
TOKEN = 'synthetic+deploy/token="only"'
BODY_MARKER = "synthetic-response-body-must-not-escape"
BASE_PATH = "/team/control-plane"
COLLECTION = "/workspace/deployments"
ID = "dep-fixture_09"
ANSWER_LIMIT = 1_048_576
REFUSAL_LIMIT = 65_536
DEADLINE = 0.3
DEADLINE_MARGIN = 0.4
REGIONS = "OMEGA_DEPLOY_REGION_ENDPOINTS"


def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def view(**extra):
    return {"id": ID, "name": "fixture", "revision": 3, "status": "live", **extra}


def summary(**extra):
    return {**view(), "url": None, "studioUrl": None, "message": None,
            "liveRevision": None, "revisionCount": None,
            "createdAt": None, "updatedAt": None, **extra}


def padded_answer(size, method="list"):
    # A valid answer with more UTF-8 bytes than characters catches character limits.
    value = {"deployments": []} if method == "list" else view()
    prefix, suffix = compact(value)[:-1] + b',"ignored":"', b'"}'
    pairs, remainder = divmod(size - len(prefix) - len(suffix), 2)
    return prefix + "é".encode("utf-8") * pairs + b"x" * remainder + suffix


@dataclass
class Reply:
    status: int = 200
    body: bytes = b""
    headers: dict = field(default_factory=dict)
    chunks: tuple = ()
    interval: float = 0.0
    declared_length: object = None
    omit_length: bool = False
    chunked: bool = False
    no_headers: bool = False
    stall_after_body: bool = False
    disconnect: bool = False


def json_reply(value, status=200, **headers):
    return Reply(status, compact(value), {"Content-Type": "application/json", **headers})


class Fixture:
    """Ephemeral 127.0.0.1 listener recording actual requests, never client mocks."""

    def __init__(self, replies=None):
        self.calls = []
        self.errors = []
        self.replies = deque(replies or [])
        self.stop = threading.Event()
        self.lock = threading.Lock()
        self.chunks_sent = 0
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
                            "body": raw}
                    with owner.lock:
                        owner.calls.append(call)
                        reply = (owner.replies.popleft() if owner.replies else
                                 json_reply({"error": "fixture exhausted"}, 598))
                    if reply.disconnect:
                        self.connection.shutdown(socket.SHUT_RDWR)
                        return
                    if reply.no_headers:
                        # Finite backstop even if the implementation has no deadline.
                        owner.stop.wait(3)
                        return
                    self.send_response(reply.status)
                    for key, value in reply.headers.items():
                        self.send_header(key, value)
                    self.send_header("Connection", "close")
                    chunks = reply.chunks or (reply.body,)
                    if reply.chunked:
                        self.send_header("Transfer-Encoding", "chunked")
                    elif not reply.omit_length:
                        length = sum(map(len, chunks))
                        self.send_header("Content-Length", str(
                            length if reply.declared_length is None else reply.declared_length))
                    self.end_headers()
                    for index, chunk in enumerate(chunks):
                        if index and owner.stop.wait(reply.interval):
                            return
                        if reply.chunked:
                            if not chunk:
                                continue
                            self.wfile.write(f"{len(chunk):x}\r\n".encode() + chunk + b"\r\n")
                        else:
                            self.wfile.write(chunk)
                        self.wfile.flush()
                        with owner.lock:
                            owner.chunks_sent += 1
                    if reply.stall_after_body:
                        owner.stop.wait(3)
                    elif reply.chunked:
                        self.wfile.write(b"0\r\n\r\n")
                        self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                    pass
                except Exception as error:
                    owner.errors.append(error)
                finally:
                    self.close_connection = True

            do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = handle_request

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.thread = threading.Thread(target=self.server.serve_forever,
                                       kwargs={"poll_interval": 0.01}, daemon=True)
        self.thread.start()
        self.origin = f"http://127.0.0.1:{self.server.server_port}"
        self.url = self.origin + BASE_PATH

    def close(self):
        self.stop.set()
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        if self.errors:
            raise AssertionError(f"Loopback fixture failed: {self.errors!r}")


class DeploymentClientTests(unittest.TestCase):
    def setUp(self):
        # Missing implementation is one assertion failure per case, not an import
        # or collection error. Errors within a present implementation still propagate.
        package = importlib.util.find_spec("omega_client")
        self.assertIsNotNone(package, "omega_client must exist in the sibling src directory")
        locations = list(package.submodule_search_locations or [])
        self.assertIn((SRC / "omega_client").resolve(),
                      [Path(path).resolve() for path in locations])
        spec = importlib.util.find_spec("omega_client.deployments")
        self.assertIsNotNone(spec, "omega_client.deployments must be implemented")
        self.assertEqual(Path(spec.origin).resolve(),
                         (SRC / "omega_client" / "deployments.py").resolve())
        module = importlib.import_module("omega_client.deployments")
        self.Client = getattr(module, "DeploymentClient", None)
        self.assertTrue(callable(self.Client), "DeploymentClient must be callable")
        self.error_type = getattr(module, "DeploymentClientError", None)
        self.assertTrue(isinstance(self.error_type, type) and issubclass(self.error_type, Exception),
                        "DeploymentClientError must be an exception class")
        # Ordinary cases cannot accidentally use a developer's ambient proxy.
        # The proxy-specific case replaces these with a second loopback listener.
        environment = {name: "" for name in
                       ("http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY",
                        "no_proxy", "NO_PROXY")}
        patcher = mock.patch.dict(os.environ, environment)
        patcher.start()
        self.addCleanup(patcher.stop)
        os.environ.pop(REGIONS, None)  # restored by the patcher; only the region cases set an endpoint map

    def fixture(self, replies=None):
        server = Fixture(replies)
        self.addCleanup(server.close)
        return server

    def client(self, server, **options):
        return self.Client(server.url, TOKEN, **{"timeout": 1.5, **options})

    def invoke(self, client, method):
        return client.list() if method == "list" else client.get(ID)

    def path(self, method):
        return COLLECTION if method == "list" else COLLECTION + "/" + ID

    def wire(self, server, paths, token=TOKEN):
        self.assertEqual([(call["method"], call["path"]) for call in server.calls],
                         [("GET", BASE_PATH + path) for path in paths])
        for call in server.calls:
            headers = call["headers"]
            self.assertEqual(headers.get("authorization"), "Bearer " + token)
            self.assertEqual(headers.get("accept"), "application/json")
            self.assertEqual(call["body"], b"")
            for absent in ("cookie", "cookie2", "proxy-authorization", "proxy-connection",
                           "forwarded", "via", "idempotency-key", "content-type"):
                self.assertNotIn(absent, headers)
            self.assertNotIn(TOKEN, call["path"])
            self.assertNotIn(quote(TOKEN, safe=""), call["path"])

    def error(self, operation, code, status=None, message=None):
        with self.assertRaises(self.error_type) as caught:
            operation()
        error = caught.exception
        self.assertEqual(error.code, code)
        self.assertEqual(error.status, status)
        if message is not None:
            self.assertEqual(str(error), message)
        public = "\n".join((str(error), repr(error), repr(error.args),
                            json.dumps(vars(error), default=repr),
                            "".join(traceback.format_exception(type(error), error, error.__traceback__))))
        # A suppressed context is still reachable from the error: walk every chained exception and its fields.
        link, seen = error.__cause__ or error.__context__, []
        while link is not None and all(link is not other for other in seen):
            seen.append(link)
            public += "\n" + repr(link) + "\n" + json.dumps(vars(link), default=repr) + "\n" + repr(link.args)
            link = link.__cause__ or link.__context__
        for spelling in (TOKEN, quote(TOKEN, safe=""), quote(TOKEN, safe="").lower(),
                         json.dumps(TOKEN)[1:-1], BODY_MARKER):
            self.assertNotIn(spelling, public)
        return error

    def test_constructor_is_lazy_and_accepts_https_and_loopback(self):
        server = self.fixture([json_reply({"deployments": []})])
        bases = (server.url + "///", "https://deploy.example.test/prefix",
                 "http://localhost:12345/prefix", "http://127.0.0.2:12345",
                 "http://[::1]:12345/prefix")
        with mock.patch.object(socket, "getaddrinfo") as resolve, \
                mock.patch.object(socket.socket, "connect") as connect:
            for base in bases:
                with self.subTest(base=base):
                    self.Client(base, TOKEN)
            resolve.assert_not_called()
            connect.assert_not_called()
        self.assertEqual(server.calls, [])
        self.assertEqual(self.Client(server.url + "///", TOKEN).list(), [])
        self.wire(server, [COLLECTION])

    def test_list_preserves_order_projects_fields_and_wire(self):
        first = view(id="dep-z", liveRevision=3, revisionCount=4,
                     createdAt="created", updatedAt="updated", url="https://agent.example.test",
                     studioUrl="https://studio.example.test", message="serving",
                     accessToken=TOKEN, unknown={"private": TOKEN}, revisions=[{"revision": 1}])
        second = view(id="dep-a", revision=1, status="queued")
        server = self.fixture([json_reply({"deployments": [first, second], "accessToken": TOKEN})])
        self.assertEqual(self.client(server).list(), [
            summary(id="dep-z", liveRevision=3, revisionCount=4, createdAt="created",
                    updatedAt="updated", url="https://agent.example.test",
                    studioUrl="https://studio.example.test", message="serving"),
            summary(id="dep-a", revision=1, status="queued"),
        ])
        self.wire(server, [COLLECTION])

    def test_list_normalizes_optional_metadata(self):
        raw = view(liveRevision=None, revisionCount=True, createdAt=5, updatedAt=False,
                   urlReach="future-reach", urlNote=7,
                   observe={"projectName": "fixture-project", "captureContent": False,
                            "projectId": 7, "link": "future-link",
                            "linkError": {"code": "offline", "message": "not linked", "accessToken": TOKEN},
                            "alertsDeferred": {"reason": "fixture", "unknown": TOKEN}, "accessToken": TOKEN},
                   deletion={"id": "delete-1", "kind": "delete", "status": "completed",
                             "idempotencyKey": "fixture-key", "error": None, "errorCode": "none",
                             "accessToken": TOKEN})
        server = self.fixture([json_reply({"deployments": [raw]})])
        self.assertEqual(self.client(server).list(), [summary(
            urlReach="unknown", urlNote=None,
            observe={"projectName": "fixture-project", "captureContent": False, "projectId": None,
                     "link": "unknown", "linkError": {"code": "offline", "message": "not linked"},
                     "alertsDeferred": {"reason": "fixture"}},
            deletion={"id": "delete-1", "kind": "delete", "status": "completed",
                      "idempotencyKey": "fixture-key", "error": None, "errorCode": "none"})])
        self.wire(server, [COLLECTION])

    def test_get_projects_revisions_and_operation(self):
        raw = view(liveRevision=2, accessToken=TOKEN, settings={"private": TOKEN}, revisions=[
            {"revision": 1, "status": "superseded", "live": True, "accessToken": TOKEN},
            {"revision": 3, "status": "future-state", "live": True,
             "message": 7, "changeMessage": "new build", "createdAt": "t3",
             "bundle": {"sha256": "a" * 64, "files": 4, "data": TOKEN}},
            {"revision": 2, "status": "live", "live": False, "liveAt": "t2", "secretRefs": [TOKEN]},
        ], operation={"action": "rollback", "revision": 2, "status": "live", "message": "ready",
                      "startedAt": "start", "endedAt": "end", "accessToken": TOKEN})
        server = self.fixture([json_reply(raw)])
        self.assertEqual(self.client(server).get(ID), {
            **summary(liveRevision=2),
            "revisions": [
                {"revision": 3, "status": "unknown", "live": False, "message": None,
                 "changeMessage": "new build", "createdAt": "t3", "liveAt": None,
                 "failedAt": None, "bundle": {"sha256": "a" * 64, "files": 4}},
                {"revision": 2, "status": "live", "live": True, "message": None,
                 "changeMessage": None, "createdAt": None, "liveAt": "t2", "failedAt": None, "bundle": None},
                {"revision": 1, "status": "superseded", "live": False, "message": None,
                 "changeMessage": None, "createdAt": None, "liveAt": None, "failedAt": None, "bundle": None},
            ],
            "operation": {"action": "rollback", "revision": 2, "status": "live", "message": "ready",
                          "startedAt": "start", "endedAt": "end"},
        })
        self.wire(server, [COLLECTION + "/" + ID])

    def test_get_defaults_and_normalizes_optional_values(self):
        server = self.fixture([json_reply(view()), json_reply(view(
            liveRevision=None, revisionCount=-1, createdAt=[], updatedAt={},
            urlReach=None, urlNote=None, observe=None, deletion=None,
            revisions=[{"revision": 1, "status": False, "bundle": {"sha256": "digest", "files": True}},
                       {"revision": 1, "status": "failed", "bundle": {"sha256": 7}}],
            operation={"revision": True, "accessToken": TOKEN}))])
        client = self.client(server)
        self.assertEqual(client.get(ID), {**summary(), "revisions": [], "operation": None})
        self.assertEqual(client.get(ID), {
            **summary(urlReach=None, urlNote=None, observe=None, deletion=None),
            "revisions": [
                {"revision": 1, "status": "unknown", "live": False, "message": None,
                 "changeMessage": None, "createdAt": None, "liveAt": None, "failedAt": None,
                 "bundle": {"sha256": "digest", "files": None}},
                {"revision": 1, "status": "failed", "live": False, "message": None,
                 "changeMessage": None, "createdAt": None, "liveAt": None, "failedAt": None, "bundle": None},
            ], "operation": None,
        })
        self.wire(server, [COLLECTION + "/" + ID] * 2)

    def test_get_encodes_each_validated_id_as_one_segment(self):
        # JS validates [A-Za-z0-9_-]{1,128} before encodeURIComponent, so every
        # admitted id is unchanged by encoding. Reserved characters are refused.
        ids = ("A_z-09", "x" * 128)
        server = self.fixture([json_reply(view(id=value)) for value in ids])
        client = self.client(server)
        for value in ids:
            with self.subTest(length=len(value)):
                self.assertEqual(client.get(value)["id"], value)
        self.wire(server, [COLLECTION + "/" + quote(value, safe="") for value in ids])

    def test_get_rejects_invalid_ids_without_dispatch(self):
        server = self.fixture()
        client = self.client(server)
        for value in ("", ".", "..", "a/b", "a?b", "a#b", "a b", "%2F", "é", "x" * 129, None, 7):
            with self.subTest(value=value):
                self.error(lambda: client.get(value), "invalid_request", message=
                           "A deployment id is 1 to 128 letters, digits, dashes or underscores.")
        self.assertEqual(server.calls, [])

    def test_get_rejects_mismatched_identity(self):
        server = self.fixture([json_reply(view(id="other-deployment"))])
        self.error(lambda: self.client(server).get(ID), "invalid_response",
                   message="The control plane returned an invalid deployment.")
        self.wire(server, [COLLECTION + "/" + ID])

    def test_invalid_base_urls_are_refused_before_io(self):
        server = self.fixture()
        credential_url = server.url.replace("http://", "http://user:" + quote(TOKEN, safe="") + "@")
        bases = ("", "not-a-url", "//127.0.0.1/path", "https:///missing-host",
                 "http://deploy.example.test", "http://127.example.test",
                 "http://127.0.0.1.example.test", "ftp://127.0.0.1",
                 "http://127.0.0.1:invalid", "http://127.0.0.1:65536",
                 credential_url, server.url + "?token=" + quote(TOKEN, safe=""),
                 server.url + "#" + quote(TOKEN, safe=""))
        with mock.patch.object(socket, "getaddrinfo") as resolve, \
                mock.patch.object(socket.socket, "connect") as connect:
            for index, base in enumerate(bases):
                with self.subTest(form=index):
                    error = self.error(lambda: self.Client(base, TOKEN), "invalid_request")
                    self.assertNotIn(credential_url, str(error))
            resolve.assert_not_called()
            connect.assert_not_called()
        self.assertEqual(server.calls, [])

    def test_invalid_tokens_and_timeouts_are_refused_before_io(self):
        server = self.fixture()
        with mock.patch.object(socket, "getaddrinfo") as resolve, \
                mock.patch.object(socket.socket, "connect") as connect:
            for token in ("", "   ", "bad\nheader", "bad\rheader", "bad\x7f", "é", None, 7):
                with self.subTest(token=repr(token)):
                    self.error(lambda: self.Client(server.url, token), "invalid_request")
            for timeout in (0, -1, float("nan"), float("inf"), float("-inf")):
                with self.subTest(timeout=timeout):
                    self.error(lambda: self.Client(server.url, TOKEN, timeout=timeout), "invalid_request")
            resolve.assert_not_called()
            connect.assert_not_called()
        self.assertEqual(server.calls, [])

    def test_huge_timeouts_are_refused_or_capped(self):
        server = self.fixture([json_reply({"deployments": []})])
        self.error(lambda: self.Client(server.url, TOKEN, timeout=10 ** 400), "invalid_request")
        self.assertEqual(self.Client(server.url, TOKEN, timeout=1e100).list(), [])
        self.wire(server, [COLLECTION])

    def test_ipv6_base_without_port_uses_the_scheme_default(self):
        for base, expected in (("http://[::1]/prefix", ("::1", 80)), ("https://[2001:db8::abcd]", ("2001:db8::abcd", 443))):
            with self.subTest(base=base):
                seen = []

                def resolve(host, port, *args, **kwargs):
                    seen.append((host, port))
                    raise socket.gaierror("synthetic resolution failure")
                with mock.patch.object(socket, "getaddrinfo", side_effect=resolve):
                    self.error(lambda: self.Client(base, TOKEN, timeout=1).list(), "network")
                self.assertEqual(seen[:1], [expected])

    def test_unicode_path_prefix_is_sent_percent_encoded(self):
        server = self.fixture([json_reply({"deployments": []})])
        self.assertEqual(self.Client(server.origin + "/caf\u00e9/", TOKEN, timeout=1.5).list(), [])
        self.assertEqual([call["path"] for call in server.calls], ["/caf%C3%A9" + COLLECTION])

    def test_connection_attempts_share_the_total_deadline(self):
        server = self.fixture()
        address = ("127.0.0.1", server.server.server_port)

        def unreachable(sock, _address):
            time.sleep(min(sock.gettimeout() or 0, 1.0))
            raise TimeoutError()
        addresses = [(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", address)] * 3
        with mock.patch.object(socket, "getaddrinfo", return_value=addresses), \
                mock.patch.object(socket.socket, "connect", unreachable):
            client = self.client(server, timeout=DEADLINE)
            start = time.monotonic()
            self.error(client.list, "timeout")
            self.assertLess(time.monotonic() - start, DEADLINE + DEADLINE_MARGIN,
                            "Each connection attempt must use what is left of one total deadline")
        self.assertEqual(server.calls, [])

    def test_name_resolution_shares_the_total_deadline(self):
        server = self.fixture([json_reply({"deployments": []})])
        address = [(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", ("127.0.0.1", server.server.server_port))]
        release, answered = threading.Event(), threading.Event()

        def hung_resolver(*_args, **_kwargs):
            # A resolver that answers only after the test lets it, long after the deadline.
            release.wait(5)
            answered.set()
            return address
        with mock.patch.object(socket, "getaddrinfo", hung_resolver):
            client = self.client(server, timeout=DEADLINE)
            start = time.monotonic()
            self.error(client.list, "timeout")
            elapsed = time.monotonic() - start
            self.assertLess(elapsed, DEADLINE + DEADLINE_MARGIN, "Name resolution must not outlast the total deadline")
            self.assertGreaterEqual(elapsed, DEADLINE * 0.5)
            release.set()
            self.assertTrue(answered.wait(2), "The late resolver call still finishes")
        time.sleep(0.2)
        self.assertEqual(server.calls, [], "A late resolver answer is ignored: nothing is sent")

    def test_resolver_answer_inside_the_deadline_is_used(self):
        server = self.fixture([json_reply({"deployments": []})])
        address = [(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", ("127.0.0.1", server.server.server_port))]

        def slow_resolver(*_args, **_kwargs):
            time.sleep(DEADLINE * 0.2)
            return address
        with mock.patch.object(socket, "getaddrinfo", slow_resolver):
            self.assertEqual(self.client(server, timeout=1.5).list(), [])
        self.wire(server, [COLLECTION])

    # ---- create (slice 2a): a prebuilt bundle, one POST, the JavaScript client's request and key ----

    def module(self):
        return importlib.import_module("omega_client.deployments")

    def test_request_and_key_match_the_javascript_vectors(self):
        cases = {case["id"]: case for case in json.loads((HERE / "deployment-vector-cases.json").read_text())["cases"]}
        vectors = json.loads((HERE / "deployment-vectors.json").read_text())["vectors"]
        self.assertEqual(sorted(v["id"] for v in vectors), sorted(cases))
        module = self.module()
        for vector in vectors:
            case = cases[vector["id"]]
            with self.subTest(case=case["id"]):
                request = module.deployment_request(
                    case["name"], case["archive"].encode(), case["contentSha256"], env=case["env"],
                    secret_refs=case["secretRefs"], studio=case["studio"], image=case.get("image"), region=case.get("region"))
                self.assertEqual(request, vector["request"])
                self.assertEqual(json.dumps(request, ensure_ascii=False, separators=(",", ":")), vector["body"])
                self.assertEqual(module.deployment_idempotency_key(request), vector["idempotencyKey"])
        keys = {vector["id"]: vector["idempotencyKey"] for vector in vectors}
        self.assertEqual(keys["minimal"], keys["same-inputs-different-archive"], "The key follows the bundle's content, not its archive")
        self.assertNotEqual(keys["minimal"], keys["region"], "An explicit region is part of the key")

    @unittest.skipUnless("--js-oracle" in sys.argv, "Enable --js-oracle for deployment name parity")
    def test_env_names_match_the_javascript_rule(self):
        oracle = subprocess.run(["node", str(HERE / "deploy-env-name-oracle.mjs")],
                                check=True, capture_output=True, text=True, timeout=10)
        module = self.module()
        rows = json.loads(oracle.stdout)
        self.assertEqual(sum(row["group"] == "ordinary" for row in rows), 20)
        mismatches = []
        for row in rows:
            group, name, problem = row["group"], row["name"], row["problem"]
            self.assertEqual(problem is None, group == "ordinary", (group, name, problem))
            for field, options in (("env", {"env": {name: "fixture"}}), ("secret_refs", {"secret_refs": [name]})):
                try:
                    module.deployment_request("fixture", b"bundle", "0" * 64, **options)
                except module.DeploymentClientError as error:
                    matches = (problem is not None and error.code == "invalid_request"
                               and (group == "invalid" or str(error) == problem))
                else:
                    matches = problem is None
                if not matches:
                    mismatches.append((field, group, name))
        self.assertFalse(mismatches, f"{len(mismatches)} JS/Python mismatches (first 20): {mismatches[:20]}")

    def created(self, **extra):
        return {"id": ID, "name": "fixture", "revision": 1, "status": "queued", "url": None, "studioUrl": None, "message": None, **extra}

    def test_create_posts_once_with_the_request_and_key(self):
        server = self.fixture([json_reply({**self.created(), "accessToken": "create-only-credential"}, 201)])
        received, module = [], self.module()
        view = self.client(server).create("fixture", b"bundle-one", content_sha256="0" * 63 + "1",
                                          env={"MODE": "prod"}, secret_refs=["B", "A", "B"], studio=True,
                                          on_access_token=lambda token, deployment: received.append((token, deployment)))
        self.assertEqual(view, self.created())
        self.assertEqual(received, [("create-only-credential", ID)])
        request = module.deployment_request("fixture", b"bundle-one", "0" * 63 + "1", env={"MODE": "prod"},
                                            secret_refs=["B", "A", "B"], studio=True)
        self.assertEqual([(call["method"], call["path"]) for call in server.calls], [("POST", BASE_PATH + COLLECTION)])
        headers = server.calls[0]["headers"]
        self.assertEqual(headers.get("authorization"), "Bearer " + TOKEN)
        self.assertEqual(headers.get("accept"), "application/json")
        self.assertEqual(headers.get("content-type"), "application/json")
        self.assertEqual(headers.get("idempotency-key"), module.deployment_idempotency_key(request))
        for absent in ("cookie", "cookie2", "proxy-authorization", "forwarded", "via"):
            self.assertNotIn(absent, headers)
        self.assertEqual(json.loads(server.calls[0]["body"]), request)

    def test_create_consumes_the_credential_before_validating_the_view(self):
        server = self.fixture([json_reply({"accessToken": "create-only-credential", "id": "dep-raw"}, 201)])
        received = []
        self.error(lambda: self.client(server).create("fixture", b"bundle-one", content_sha256="1" * 64,
                                                     on_access_token=lambda token, deployment: received.append((token, deployment))),
                   "invalid_response", message="The control plane returned an invalid deployment.")
        self.assertEqual(received, [("create-only-credential", "dep-raw")])
        self.assertEqual(len(server.calls), 1)

    def test_create_refusals_are_fixed_and_never_retried(self):
        for status, code in ((409, "conflict"), (503, "unavailable"), (401, "unauthorized")):
            with self.subTest(status=status):
                server = self.fixture([json_reply({"error": {"message": BODY_MARKER + TOKEN}}, status)])
                error = self.error(lambda: self.client(server).create("fixture", b"x", content_sha256="1" * 64), code, status)
                self.assertTrue(str(error).startswith(f"The control plane refused to create the deployment (HTTP {status})"))
                self.assertEqual(len(server.calls), 1)
        server = self.fixture([Reply(no_headers=True)])
        self.error(lambda: self.client(server, timeout=DEADLINE).create("fixture", b"x", content_sha256="1" * 64), "timeout")
        self.assertEqual(len(server.calls), 1, "An unanswered create is not sent again")

    def test_create_rejects_invalid_input_before_io(self):
        server = self.fixture()
        client, digest = self.client(server), "a" * 64
        bad = (dict(name="Fixture"), dict(name="1abc"), dict(name="a" * 41), dict(name=""), dict(name=None),
               dict(archive="text"), dict(archive=None), dict(content_sha256="abc"), dict(content_sha256="A" * 64),
               dict(content_sha256=None), dict(env={"1A": "x"}), dict(env={"A-B": "x"}), dict(env={"OMEGA_SERVE_TOKEN": "x"}),
               dict(env={"A": 1}), dict(env={"A": "\ud800"}), dict(env=["A"]), dict(secret_refs=["bad-name"]),
               dict(secret_refs=["OMEGA_DEPLOY_NAME"]), dict(secret_refs="A"), dict(studio="yes"),
               dict(image="img:latest"), dict(image="img@sha256:" + "A" * 64), dict(image=" img@sha256:" + digest),
               dict(image="i" * 441 + "@sha256:" + digest))  # 513 characters: one over the limit
        for index, fields in enumerate(bad):
            options = {"name": "fixture", "archive": b"x", "content_sha256": digest, **fields}
            with self.subTest(form=index):
                self.error(lambda: client.create(options.pop("name"), options.pop("archive"), **options), "invalid_request")
        self.assertEqual(server.calls, [])

    # ---- revisions, fenced rollback, refusal facts and create_from_directory (slice 3) ----

    def detail(self, **extra):
        fields = {"liveRevision": 3, "revisions": [{"revision": 3, "status": "live"}, {"revision": 2, "status": "superseded"}], **extra}
        return view(**fields)

    def test_revisions_reads_the_deployment_once(self):
        server = self.fixture([json_reply(self.detail())])
        result = self.client(server).revisions(ID)
        self.assertEqual(set(result), {"id", "name", "liveRevision", "revisions"})
        self.assertEqual((result["id"], result["liveRevision"]), (ID, 3))
        self.assertEqual([r["revision"] for r in result["revisions"]], [3, 2])
        self.wire(server, [COLLECTION + "/" + ID])

    def rollback_call(self, server):
        call = server.calls[0]
        return call["method"], call["path"], call["headers"], json.loads(call["body"])

    def test_rollback_is_one_fenced_post(self):
        server = self.fixture([json_reply(self.detail(liveRevision=2)), json_reply(self.detail(liveRevision=2))])
        client = self.client(server)
        result = client.rollback(ID, 2, expect_live=3)
        self.assertEqual((result["id"], result["liveRevision"]), (ID, 2))
        method, path, headers, body = self.rollback_call(server)
        self.assertEqual((method, path), ("POST", BASE_PATH + COLLECTION + "/" + ID + "/revisions/2/rollback"))
        self.assertEqual(body, {"expectedRevision": 3})
        self.assertRegex(headers.get("idempotency-key"), r"^omega-rollback-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
        self.assertEqual(headers.get("content-type"), "application/json")
        self.assertEqual(headers.get("authorization"), "Bearer " + TOKEN)
        client.rollback(ID, 2, expect_live=3, reason="bad release", idempotency_key="retry-key-1")
        self.assertEqual(json.loads(server.calls[1]["body"]), {"expectedRevision": 3, "reason": "bad release"})
        self.assertEqual(server.calls[1]["headers"].get("idempotency-key"), "retry-key-1")

    def test_rollback_rejects_another_deployment_and_bad_input(self):
        server = self.fixture([json_reply(self.detail(id="other-deployment"))])
        self.error(lambda: self.client(server).rollback(ID, 2, expect_live=3), "invalid_response",
                   message="The control plane returned an invalid deployment.")
        server = self.fixture()
        client = self.client(server)
        for fields in (dict(revision=0), dict(revision=True), dict(revision=1.5), dict(revision="2"), dict(revision=2 ** 53),
                       dict(expect_live=0), dict(expect_live=None), dict(reason=7), dict(idempotency_key=""),
                       dict(idempotency_key=" key"), dict(idempotency_key="key "), dict(idempotency_key="k" * 257),
                       dict(idempotency_key="a\nb"), dict(id="a/b")):
            options = {"id": ID, "revision": 2, "expect_live": 3, **fields}
            with self.subTest(fields=repr(fields)):
                self.error(lambda: client.rollback(options.pop("id"), options.pop("revision"), **options), "invalid_request")
        self.assertEqual(server.calls, [])

    def test_conflicts_report_the_live_revision_and_server_code(self):
        cases = (
            ({"error": {"code": "revision_conflict", "detail": {"liveRevision": 4}}}, "revision_conflict", 4,
             "The control plane refused to roll back (HTTP 409, revision_conflict): revision 4 is live now; read the deployment again and decide again."),
            ({"error": {"code": "revision_conflict"}}, "revision_conflict", None,
             "The control plane refused to roll back (HTTP 409, revision_conflict): nothing is live to roll back from, or that revision never went live; only a revision that served before can be rolled back to."),
            ({"code": "deployment_busy"}, "deployment_busy", None,
             "The control plane refused to roll back (HTTP 409, deployment_busy): another change to this deployment is running; try again shortly."),
            ({"error": {"code": TOKEN, "message": BODY_MARKER}}, None, None,
             "The control plane refused to roll back (HTTP 409): the deployment changed or is busy; read it again and retry."),
        )
        for body, server_code, live, message in cases:
            with self.subTest(server_code=server_code, live=live):
                server = self.fixture([json_reply(body, 409)])
                error = self.error(lambda: self.client(server).rollback(ID, 2, expect_live=3), "conflict", 409, message)
                self.assertEqual((error.server_code, error.live_revision), (server_code, live))
                self.assertEqual(len(server.calls), 1)

    def test_rate_limits_report_when_to_retry(self):
        for headers, body, seconds in (({"Retry-After": "7"}, {}, 7), ({"Retry-After": "7"}, {"retryAfterSeconds": 2}, 2),
                                       ({"Retry-After": "soon"}, {}, None), ({}, {"error": {"detail": {"retryAfterSeconds": 9}}}, 9)):
            with self.subTest(headers=headers, body=body):
                server = self.fixture([json_reply(body, 429, **headers)])
                when = "later" if seconds is None else f"in {seconds} s"
                error = self.error(self.client(server).list, "rate_limited", 429,
                                   f"The control plane refused to list deployments (HTTP 429): too many requests; try again {when}.")
                self.assertEqual(error.retry_after_seconds, seconds)
                self.assertEqual(len(server.calls), 1)

    def test_create_from_directory_bundles_then_creates(self):
        import tempfile
        bundle_module = importlib.import_module("omega_client.bundle")
        with tempfile.TemporaryDirectory() as root:
            Path(root, "omega.studio.json").write_text('{"entries": []}\n')
            Path(root, "agent.py").write_text("print('hi')\n")
            expected = bundle_module.bundle_project(root)
            server = self.fixture([json_reply(self.created(), 201)])
            view = self.client(server).create_from_directory("fixture", root, studio=True)
        self.assertEqual(view, self.created())
        body = json.loads(server.calls[0]["body"])
        self.assertEqual(body["bundle"]["contentSha256"], expected.content_sha256)
        self.assertEqual(body["serve"], {"studio": True})
        self.assertEqual(len(server.calls), 1)

    def test_create_from_directory_reports_what_it_leaves_out(self):
        import tempfile
        logger = "omega_client.deployments"
        with tempfile.TemporaryDirectory() as root:
            Path(root, "agent.py").write_text("print('hi')\n")
            server = self.fixture([json_reply(self.created(), 201)] * 3)
            with self.assertNoLogs(logger):
                self.client(server).create_from_directory("fixture", root)
            Path(root, "dist").mkdir()
            Path(root, ".env").write_text("A=1\n")
            with self.assertLogs(logger, "WARNING") as logs:
                self.client(server).create_from_directory("fixture", root)
            self.assertEqual([record.getMessage() for record in logs.records],
                             ['Left out of the bundle: ".env" (secret), "dist/" (local-state)'])
            for index in range(20):
                Path(root, f"{index:02}.pem").write_text("1\n")
            with self.assertLogs(logger, "WARNING") as logs:
                self.client(server).create_from_directory("fixture", root)
            self.assertTrue(logs.records[0].getMessage().endswith('"18.pem" (secret), and 2 more'), logs.output)
        self.assertEqual(len(server.calls), 3)

    def test_create_from_directory_refuses_a_secret_before_any_request(self):
        import tempfile
        bundle_module = importlib.import_module("omega_client.bundle")
        with tempfile.TemporaryDirectory() as root:
            Path(root, "notes.txt").write_text("postgres://svc:" + "made-up@db.example/app\n")
            server = self.fixture([json_reply(self.created(), 201)])
            with self.assertRaisesRegex(bundle_module.BundleError, "Refusing to bundle notes.txt"):
                self.client(server).create_from_directory("fixture", root)
            self.assertEqual(server.calls, [])
            self.assertEqual(self.client(server).create_from_directory("fixture", root, allow_secret_files=["notes.txt"]),
                             self.created())

    # ---- regions: a trusted endpoint map picks the control plane; wrong_region is a referral, never followed ----

    def regional(self, server, region="eu", base_url=None, endpoints=None):
        endpoints = {"eu": server.url, "us": "https://us.example.test/cp"} if endpoints is None else endpoints
        with mock.patch.dict(os.environ, {REGIONS: endpoints if isinstance(endpoints, str) else json.dumps(endpoints)}):
            return self.Client(base_url, TOKEN, timeout=1.5, region=region)

    def test_region_selects_its_endpoint_and_asserts_it_on_reads(self):
        server = self.fixture([json_reply({"deployments": []}), json_reply(self.detail()), json_reply(self.detail()),
                               json_reply(self.detail(liveRevision=2))])
        client = self.regional(server)
        self.assertEqual(client.list(), [])
        self.assertEqual(client.get(ID)["id"], ID)
        self.assertEqual(client.revisions(ID)["liveRevision"], 3)
        self.wire(server, [COLLECTION + "?region=eu", COLLECTION + "/" + ID + "?region=eu", COLLECTION + "/" + ID + "?region=eu"])
        client.rollback(ID, 2, expect_live=3)
        self.assertEqual(server.calls[3]["path"], BASE_PATH + COLLECTION + "/" + ID + "/revisions/2/rollback")
        for region, base in (("eu", server.url), ("eu", server.url + "//"), ("us", "https://US.example.test:443/cp/")):
            with self.subTest(base=base):
                self.regional(server, region=region, base_url=base)  # the same endpoint, spelled differently

    def test_region_enters_the_create_body_and_key(self):
        server = self.fixture([json_reply(self.created(), 201)])
        module = self.module()
        self.assertEqual(self.regional(server).create("fixture", b"bundle-one", content_sha256="0" * 63 + "1"), self.created())
        request = module.deployment_request("fixture", b"bundle-one", "0" * 63 + "1", region="eu")
        plain = module.deployment_request("fixture", b"bundle-one", "0" * 63 + "1")
        self.assertEqual(list(request)[:4], ["protocol", "name", "region", "kind"])
        self.assertEqual({key: value for key, value in request.items() if key != "region"}, plain)
        self.assertEqual(server.calls[0]["body"], compact(request))
        self.assertEqual(server.calls[0]["path"], BASE_PATH + COLLECTION)
        self.assertEqual(server.calls[0]["headers"].get("idempotency-key"), module.deployment_idempotency_key(request))
        self.assertNotEqual(module.deployment_idempotency_key(request), module.deployment_idempotency_key(plain))

    def test_without_a_region_the_map_selects_nothing(self):
        server = self.fixture([json_reply({"deployments": []}), json_reply(self.created(), 201)])
        with mock.patch.dict(os.environ, {REGIONS: json.dumps({"eu": "https://eu.example.test"})}):
            client = self.client(server)
        client.list()
        client.create("fixture", b"x", content_sha256="1" * 64)
        self.assertEqual([call["path"] for call in server.calls], [BASE_PATH + COLLECTION] * 2)
        self.assertNotIn("region", json.loads(server.calls[1]["body"]))

    def test_region_configuration_is_refused_before_io(self):
        server = self.fixture()
        invalid_map = (f"{REGIONS} must be a JSON object of lowercase region names and HTTPS endpoints (HTTP only for loopback), "
                       "without credentials, query, fragment or whitespace.")
        for region in ("EU", "e", "abcdefghi", "eu\n", "e1", "", 1, ["eu"]):
            with self.subTest(region=region):
                self.error(lambda: self.regional(server, region=region), "invalid_request", message="region must be a lowercase region name.")
        for endpoints in ("", "[]", "null", "{", "NaN", '{"eu": NaN}', {"EU": "https://x.test"}, {"e": "https://x.test"},
                          {"eu": "http://example.test"}, {"eu": "http://127.0.0.2:1"}, {"eu": "https://user:pass@x.test"},
                          {"eu": "https://x.test?q=1"}, {"eu": "https://x.test#f"}, {"eu": "https://x.test/a b"},
                          {"eu": " https://x.test"}, {"eu": "https://x.test\\y"}, {"eu": "https://x.test/\x01"}, {"eu": 1},
                          {"eu": "x.test"}, {"eu": "https://"}, {"eu": "https://x.test:99999"}, {"eu": "ftp://x.test"},
                          {"eu": server.url, "us": "https://@us.test"}):
            for region in ("eu", None):
                with self.subTest(endpoints=endpoints, region=region):
                    self.error(lambda: self.regional(server, region=region, base_url=server.url, endpoints=endpoints),
                               "invalid_request", message=invalid_map)
        for region, endpoints in (("eu", None), ("fr", {"eu": server.url})):
            with self.subTest(region=region):
                with mock.patch.dict(os.environ, {} if endpoints is None else {REGIONS: json.dumps(endpoints)}):
                    self.error(lambda: self.Client(None, TOKEN, region=region), "invalid_request",
                               message=f"Add region {region} to {REGIONS} with its control-plane endpoint before deploying.")
        for base in ("https://other.example.test", server.url + "/other", server.origin):
            with self.subTest(base=base):
                self.error(lambda: self.regional(server, base_url=base), "invalid_request",
                           message="base_url must match the endpoint selected by region.")
        for endpoints in ({"eu": "http://localhost:1/x"}, {"eu": "http://[::1]:1"}, {"eu": "HTTPS://EU.example.test"}):
            with self.subTest(valid=endpoints):
                self.regional(server, endpoints=endpoints)
        self.assertEqual(server.calls, [])

    def wrong_region(self, **detail):
        return json_reply({"schemaVersion": "omega-workspace-deployments/v1",
                           "error": {"code": "wrong_region", "message": BODY_MARKER + TOKEN, "detail": {"region": "us", **detail}}}, 400)

    def test_wrong_region_is_a_referral_and_never_followed(self):
        refused = "The control plane refused to {} (HTTP 400, wrong_region)"
        cases = (
            (dict(requestedRegion="eu", endpoint="https://eu-west.example.test/cp"), "eu", "https://eu-west.example.test/cp",
             ": this control plane serves another region. Set the endpoint for region eu to https://eu-west.example.test/cp in "
             + REGIONS + "."),
            (dict(requestedRegion="eu"), "eu", None, ": region eu is served elsewhere."),
            (dict(requestedRegion="EU<b>", endpoint="https://eu.example.test"), None, "https://eu.example.test",
             ": this control plane serves another region. Set the endpoint for the requested region to https://eu.example.test in "
             + REGIONS + "."),
        )
        unsafe = ("http://eu.example.test", "https://eu.example.test/" + TOKEN, "https://eu.example.test/" + quote(TOKEN, safe=""),
                  "https://user:pass@eu.example.test", "https://eu.example.test?next=1", "https://eu.example.test/‮",
                  "https://eu.example.test/a b", "https://eu.example.test/" + "a" * 2048, 7, None)
        cases += tuple((dict(requestedRegion="eu", endpoint=endpoint), "eu", None, ": region eu is served elsewhere.") for endpoint in unsafe)
        for index, (detail, requested, endpoint, why) in enumerate(cases):
            for method, what in (("create", "create the deployment"), ("list", "list deployments"), ("get", "read the deployment")):
                with self.subTest(case=index, method=method):
                    server = self.fixture([self.wrong_region(**detail)])
                    client = self.regional(server, endpoints={"us": server.url, "eu": "https://eu.example.test"}, region="us")
                    call = (lambda: client.create("fixture", b"x", content_sha256="1" * 64)) if method == "create" else (
                        lambda: self.invoke(client, method))
                    error = self.error(call, "bad_request", 400, refused.format(what) + why)
                    self.assertEqual((error.server_code, error.requested_region, error.endpoint), ("wrong_region", requested, endpoint))
                    self.assertEqual(len(server.calls), 1, "A referral is reported, never followed or retried")
        server = self.fixture([json_reply({"error": {"code": "wrong_region", "detail": {"requestedRegion": "eu", "endpoint": "https://eu.example.test"}}}, 403)])
        error = self.error(self.client(server).list, "forbidden", 403,
                           "The control plane refused to list deployments (HTTP 403, wrong_region): this token may not do that.")
        self.assertEqual((error.requested_region, error.endpoint), (None, None))

    def test_wrong_region_never_names_a_requested_region_holding_the_token(self):
        # As in the JavaScript client: a region-shaped token echoed back as requestedRegion is never reported or printed.
        refused = "The control plane refused to {} (HTTP 400, wrong_region): {} is served elsewhere."
        cases = (("abcdefgh", "abcdefgh", None), ("ABCDEFGH", "abcdefgh", None), ("zq", "zq", None), ("abcd", "xabcdy", None),
                 ("abcdef", "euabcdef", None), ("abcdefgh", "eu", "eu"))
        for token, requested, reported in cases:
            for method, what in (("create", "create the deployment"), ("list", "list deployments"), ("get", "read the deployment")):
                with self.subTest(token=token, requested=requested, method=method):
                    server = self.fixture([json_reply({"error": {"code": "wrong_region", "detail": {"requestedRegion": requested}}}, 400)])
                    client = self.Client(server.url, token, timeout=1.5)
                    call = (lambda: client.create("fixture", b"x", content_sha256="1" * 64)) if method == "create" else (
                        lambda: self.invoke(client, method))
                    region = "the requested region" if reported is None else "region " + reported
                    error = self.error(call, "bad_request", 400, refused.format(what, region))
                    self.assertEqual((error.server_code, error.requested_region, error.endpoint), ("wrong_region", reported, None))
                    if reported is None:
                        shown = " ".join((str(error), repr(error), repr(error.args))).lower()
                        self.assertNotIn(requested, shown)
                        self.assertNotIn(token.lower(), shown)

    def referral(self, token, detail, method, code="wrong_region"):
        """The error one call raises against a control plane that refuses it with a 400 holding `detail`."""
        server = Fixture([json_reply({"error": {"code": code, "detail": detail}}, 400)])
        try:  # closed per case: the matrices below would otherwise hold one listening socket per case
            client = self.Client(server.url, token, timeout=1.5)
            call = (lambda: client.create("fixture", b"x", content_sha256="1" * 64)) if method == "create" else (
                lambda: self.invoke(client, method))
            with self.assertRaises(self.error_type) as caught:
                call()
        finally:
            server.close()
        error = caught.exception
        return error, " ".join((str(error), repr(error), repr(error.args), json.dumps(vars(error), default=repr))).lower()

    def test_wrong_region_compares_the_token_as_sent(self):
        # As in the JavaScript client: the control plane reads the header value without spaces or tabs at either end, so
        # it echoes "abcdefgh" for the token "abcdefgh "; that echo is never reported or printed.
        for token in ("abcdefgh ", " abcdefgh", "  abcdefgh  "):
            for method in ("create", "list", "get"):
                with self.subTest(token=token, method=method):
                    error, shown = self.referral(token, {"requestedRegion": "abcdefgh"}, method)
                    self.assertEqual((error.code, error.server_code, error.requested_region, error.endpoint), ("bad_request", "wrong_region", None, None))
                    self.assertTrue(str(error).endswith(": the requested region is served elsewhere."))
                    self.assertNotIn("abcdefgh", shown)
                    error, shown = self.referral(token, {"requestedRegion": "eu", "endpoint": "https://eu.example.test/abcdefgh"}, method)
                    self.assertEqual((error.requested_region, error.endpoint), ("eu", None))
                    self.assertNotIn("abcdefgh", shown)
                    error, shown = self.referral(token, {}, method, code="abcdefgh")
                    self.assertEqual((error.code, error.server_code), ("bad_request", None))
                    self.assertNotIn("abcdefgh", shown)
        # A tab never reaches a header: the client refuses it, and the referral check trims it as Headers would.
        for token in ("abcdefgh\t", "\tabcdefgh"):
            self.error(lambda: self.Client("https://cp.example.test", token), "invalid_request",
                       message="The control plane token must be printable text on one line.")
        facts = importlib.import_module("omega_client.deployments")._refusal_facts
        body = json.dumps({"error": {"code": "wrong_region", "detail": {"requestedRegion": "abcdefgh", "endpoint": "https://abcdefgh.example.test"}}})
        for token in ("abcdefgh\t", "\tabcdefgh", "abcdefgh \t", "\t abcdefgh", "abcdefgh "):
            with self.subTest(token=token):
                self.assertEqual(facts(body.encode(), None, token)[3], (None, None))
        self.assertEqual(facts(json.dumps({"error": {"code": "abcdefgh"}}).encode(), None, "abcdefgh\t")[0], None)

    def test_wrong_region_never_names_a_piece_of_the_token(self):
        # A requested region that is a piece of the token 4 letters or longer is dropped, wherever it sits and in any case;
        # a shorter piece may be shown, so eu and us are never dropped for a token that holds them.
        long = "wxyzabcd0123efghijkl4567mnopqrst"
        refused = "The control plane refused to {} (HTTP 400, wrong_region): {} is served elsewhere."
        for length in range(2, 9):
            for where, piece in (("start", long[:length]), ("middle", long[12:12 + length]), ("end", long[-length:])):
                for token in (long, long.upper()):
                    for method, what in (("create", "create the deployment"), ("list", "list deployments"), ("get", "read the deployment")):
                        with self.subTest(length=length, where=where, token=token, method=method):
                            reported = None if length >= 4 else piece
                            error, shown = self.referral(token, {"requestedRegion": piece}, method)
                            self.assertEqual(str(error), refused.format(what, "the requested region" if reported is None else "region " + piece))
                            self.assertEqual((error.server_code, error.requested_region, error.endpoint), ("wrong_region", reported, None))
                            if reported is None:
                                self.assertNotIn(piece, shown)
        for place, piece in (("https://efghijkl.example.test/cp", "efghijkl"), ("https://EFGHIJKL.example.test/cp", "efghijkl"),
                             ("https://eu.example.test/wxyzabcd", "wxyzabcd"), ("https://eu.example.test/%6Dnopqrst", "nopqrst"),
                             ("https://eu-abcd-x.example.test", "abcd"), ("https://eu.example.test:4567/cp", "4567")):
            for method in ("create", "list", "get"):
                with self.subTest(place=place, method=method):
                    error, shown = self.referral(long, {"requestedRegion": "eu", "endpoint": place}, method)
                    self.assertEqual((error.requested_region, error.endpoint), ("eu", None))
                    self.assertNotIn(piece, shown)
                    error, shown = self.referral("abc%64ef ", {"requestedRegion": "eu", "endpoint": "https://eu.example.test/abc%64ef"}, method)
                    self.assertEqual((error.requested_region, error.endpoint), ("eu", None))
                    self.assertNotIn("abc%64ef", shown)
        error, _ = self.referral(long, {"requestedRegion": "eu", "endpoint": "https://eu.example.test/cp"}, "list")
        self.assertEqual((error.requested_region, error.endpoint), ("eu", "https://eu.example.test/cp"))
        facts = importlib.import_module("omega_client.deployments")._refusal_facts
        endpoint = lambda place, token: facts(json.dumps({"error": {"code": "wrong_region", "detail": {"endpoint": place}}}).encode(), None, token)[3][1]
        for place in ("https://eu.example.test/cp", "https://us.example.test:4100/cp"):
            self.assertEqual(endpoint(place, "synthetic-museum-apac-useast-0123"), place)
        for place in ("https://eu.example.test/%FF", "https://eu.example.test/%ZZ", "https://eu.example.test/%E9", "https://eu.example.test/50%"):
            with self.subTest(undecodable=place):  # as decodeURIComponent refuses it in JavaScript
                self.assertIsNone(endpoint(place, TOKEN))
        facts = importlib.import_module("omega_client.deployments")._refusal_facts
        region = lambda requested, token: facts(json.dumps({"error": {"code": "wrong_region", "detail": {"requestedRegion": requested}}}).encode(), None, token)[3][0]
        for requested in ("eu", "us", "apac", "useast"):
            for token in (long, "sk-synthetic-0123456789QRSTVWXYZ", "0123456789abcdef0123456789abcdef01234567"):
                self.assertEqual(region(requested, token), requested)
        held = "synthetic-museum-apac-useast-0123"
        self.assertEqual([region(requested, held) for requested in ("eu", "us", "apac", "useast")], ["eu", "us", None, None])

    def test_printable_ascii_token_with_spaces(self):
        server = self.fixture([json_reply({"deployments": []})])
        token = "synthetic token with spaces"
        self.assertEqual(self.Client(server.url, token).list(), [])
        self.wire(server, [COLLECTION], token=token)

    def test_environment_proxies_are_not_used(self):
        proxy = self.fixture()
        server = self.fixture([json_reply({"deployments": []}), json_reply(view())])
        environment = {name: proxy.origin for name in
                       ("http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY")}
        environment.update({"no_proxy": "", "NO_PROXY": ""})
        with mock.patch.dict(os.environ, environment):
            client = self.client(server)
            self.assertEqual(client.list(), [])
            self.assertEqual(client.get(ID)["id"], ID)
        self.assertEqual(proxy.calls, [])
        self.wire(server, [COLLECTION, COLLECTION + "/" + ID])

    def test_global_opener_headers_and_cookies_are_not_used(self):
        server = self.fixture([json_reply({"deployments": []}), json_reply(view())])
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        opener.addheaders = [("Cookie", "ambient=synthetic"), ("Proxy-Authorization", "Basic synthetic")]
        with mock.patch.object(urllib.request, "_opener", opener):
            client = self.client(server)
            self.assertEqual(client.list(), [])
            self.assertEqual(client.get(ID)["id"], ID)
        self.wire(server, [COLLECTION, COLLECTION + "/" + ID])

    def test_response_cookies_are_not_replayed(self):
        server = self.fixture([json_reply({"deployments": []}, **{"Set-Cookie": "session=synthetic; Path=/"}),
                               json_reply(view()), json_reply({"deployments": []})])
        client = self.client(server)
        self.assertEqual(client.list(), [])
        self.assertEqual(client.get(ID)["id"], ID)
        self.assertEqual(client.list(), [])
        self.wire(server, [COLLECTION, COLLECTION + "/" + ID, COLLECTION])

    def test_refusals_are_fixed_sanitized_and_not_retried(self):
        cases = (
            (400, "bad_request", ": it did not accept the request."),
            (401, "unauthorized", ": the token was not accepted."),
            (403, "forbidden", ": this token may not do that."),
            (404, "not_found", ": no such deployment or revision."),
            (409, "conflict", ": the deployment changed or is busy; read it again and retry."),
            (429, "rate_limited", ": too many requests; try again later."),
            (500, "server_error", ": the control plane failed to answer it."),
            (502, "server_error", ": the control plane failed to answer it."),
            (503, "unavailable", ": deployments are not available on this control plane right now."),
            (504, "server_error", ": the control plane failed to answer it."),
            (418, "refused", "."),
        )
        echo = "|".join((BODY_MARKER, TOKEN, json.dumps(TOKEN)[1:-1],
                         quote(TOKEN, safe=""), quote(TOKEN, safe="").lower()))
        for method, what in (("list", "list deployments"), ("get", "read the deployment")):
            for status, code, suffix in cases:
                with self.subTest(method=method, status=status):
                    server = self.fixture([json_reply({"error": {"code": TOKEN, "message": echo}}, status)])
                    client = self.client(server)
                    self.error(lambda: self.invoke(client, method), code, status,
                               f"The control plane refused to {what} (HTTP {status}){suffix}")
                    self.wire(server, [self.path(method)])

    def test_oversize_refusals_retain_http_category(self):
        for method in ("list", "get"):
            for size in (REFUSAL_LIMIT, REFUSAL_LIMIT + 1):
                with self.subTest(method=method, size=size):
                    body = compact({"message": BODY_MARKER + TOKEN}) + b" " * size
                    body = body[:size]
                    oversized = size > REFUSAL_LIMIT
                    server = self.fixture([Reply(status=503, body=body, omit_length=True,
                                                 stall_after_body=oversized)])
                    start = time.monotonic()
                    self.error(lambda: self.invoke(self.client(server), method), "unavailable", 503)
                    if oversized:
                        self.assertLess(time.monotonic() - start, 1.0,
                                        "Refusal reads must stop at their own byte limit")
                    self.wire(server, [self.path(method)])

    def test_retry_after_does_not_trigger_retry(self):
        server = self.fixture([json_reply({"message": BODY_MARKER}, 429, **{"Retry-After": "0"})])
        self.error(self.client(server).list, "rate_limited", 429)
        self.wire(server, [COLLECTION])

    def test_redirects_are_network_errors_and_never_followed(self):
        target = self.fixture()
        location = target.url + "/redirect-target?echo=" + quote(TOKEN, safe="")
        for method in ("list", "get"):
            for status in (300, 301, 302, 303, 304, 305, 306, 307, 308, 399):
                with self.subTest(method=method, status=status):
                    server = self.fixture([Reply(status=status, headers={"Location": location})])
                    self.error(lambda: self.invoke(self.client(server), method), "network")
                    self.wire(server, [self.path(method)])
                    self.assertEqual(target.calls, [])

    def test_invalid_json_is_fixed_invalid_response(self):
        for method, what in (("list", "list deployments"), ("get", "read the deployment")):
            for body in (b"", b"{", (BODY_MARKER + TOKEN).encode()):
                with self.subTest(method=method, body_length=len(body)):
                    server = self.fixture([Reply(body=body)])
                    self.error(lambda: self.invoke(self.client(server), method), "invalid_response",
                               message=f"The control plane returned an invalid answer to the request to {what}.")
                    self.wire(server, [self.path(method)])

    def test_invalid_list_shapes_are_rejected(self):
        for value in (None, [], "list", {}, {"deployments": None}, {"deployments": {}},
                      {"deployments": [None]}, {"deployments": [view(), []]}):
            with self.subTest(value=value):
                server = self.fixture([json_reply(value)])
                self.error(self.client(server).list, "invalid_response",
                           message="The control plane returned an invalid deployment list.")
                self.wire(server, [COLLECTION])

    def test_invalid_summary_fields_are_rejected(self):
        variants = []
        for key in ("id", "name", "revision", "status"):
            missing = view()
            del missing[key]
            variants.append(missing)
        for fields in ({"id": "bad/id"}, {"id": "x" * 129}, {"name": ""}, {"status": TOKEN},
                       {"revision": True}, {"revision": 0}, {"revision": 1.5}, {"revision": 2 ** 53},
                       {"liveRevision": True}, {"liveRevision": 0}, {"liveRevision": "3"},
                       {"liveRevision": 2 ** 53}, {"url": {}}, {"studioUrl": 7}, {"message": False},
                       {"deletion": {}}, {"deletion": {"status": "future"}}):
            variants.append(view(**fields))
        for method in ("list", "get"):
            for index, value in enumerate(variants):
                with self.subTest(method=method, variant=index):
                    server = self.fixture([json_reply({"deployments": [value]} if method == "list" else value)])
                    what = "deployment list" if method == "list" else "deployment"
                    self.error(lambda: self.invoke(self.client(server), method), "invalid_response",
                               message=f"The control plane returned an invalid {what}.")
                    self.wire(server, [self.path(method)])

    def test_invalid_detail_shapes_are_rejected(self):
        variants = [None, [], {}, view(revisions=None), view(revisions={}), view(revisions=[None])]
        variants.extend(view(revisions=[{"revision": number}])
                        for number in (None, True, 0, -1, 1.5, "1", 2 ** 53))
        for index, value in enumerate(variants):
            with self.subTest(variant=index):
                server = self.fixture([json_reply(value)])
                self.error(lambda: self.client(server).get(ID), "invalid_response",
                           message="The control plane returned an invalid deployment.")
                self.wire(server, [COLLECTION + "/" + ID])

    def test_success_body_at_byte_limit_is_accepted(self):
        for method in ("list", "get"):
            body = padded_answer(ANSWER_LIMIT, method)
            self.assertEqual(len(body), ANSWER_LIMIT)
            expected = [] if method == "list" else {**summary(), "revisions": [], "operation": None}
            for framing in ({}, {"omit_length": True}, {"chunked": True}):
                with self.subTest(method=method, framing=framing):
                    server = self.fixture([Reply(body=body, **framing)])
                    self.assertEqual(self.invoke(self.client(server), method), expected)
                    self.wire(server, [self.path(method)])

    def test_success_body_over_byte_limit_is_rejected(self):
        for method, what in (("list", "list deployments"), ("get", "read the deployment")):
            body = padded_answer(ANSWER_LIMIT + 1, method)
            self.assertEqual(len(body), ANSWER_LIMIT + 1)
            for framing in ({}, {"omit_length": True}, {"chunked": True}):
                with self.subTest(method=method, framing=framing):
                    server = self.fixture([Reply(body=body, **framing)])
                    self.error(lambda: self.invoke(self.client(server), method), "invalid_response",
                               message=f"The control plane returned an invalid answer to the request to {what}.")
                    self.wire(server, [self.path(method)])

    def test_oversize_stream_is_rejected_before_eof(self):
        for method in ("list", "get"):
            with self.subTest(method=method):
                server = self.fixture([Reply(body=padded_answer(ANSWER_LIMIT + 1, method),
                                             omit_length=True, stall_after_body=True)])
                start = time.monotonic()
                self.error(lambda: self.invoke(self.client(server), method), "invalid_response")
                self.assertLess(time.monotonic() - start, 1.0,
                                "Oversize rejection must not drain the response or wait for EOF")
                self.wire(server, [self.path(method)])

    def test_no_headers_obeys_total_deadline(self):
        for method in ("list", "get"):
            with self.subTest(method=method):
                server = self.fixture([Reply(no_headers=True)])
                client = self.client(server, timeout=DEADLINE)
                start = time.monotonic()
                self.error(lambda: self.invoke(client, method), "timeout")
                elapsed = time.monotonic() - start
                self.assertLess(elapsed, DEADLINE + DEADLINE_MARGIN)
                self.assertGreaterEqual(elapsed, DEADLINE * 0.5)
                self.wire(server, [self.path(method)])

    def test_slow_drip_obeys_total_deadline(self):
        for method in ("list", "get"):
            with self.subTest(method=method):
                body = compact({"deployments": []} if method == "list" else view())
                # Every 40 ms a byte arrives, well inside the 300 ms inactivity
                # budget. The valid JSON completes only after >2 seconds.
                chunks = tuple(bytes([byte]) for byte in body + b" " * 40)
                server = self.fixture([Reply(chunks=chunks, interval=0.04)])
                client = self.client(server, timeout=DEADLINE)
                start = time.monotonic()
                self.error(lambda: self.invoke(client, method), "timeout")
                elapsed = time.monotonic() - start
                self.assertLess(elapsed, DEADLINE + DEADLINE_MARGIN,
                                "Socket inactivity timeout is not a total response deadline")
                self.assertGreaterEqual(elapsed, DEADLINE * 0.5)
                self.assertGreaterEqual(server.chunks_sent, 2, "The fixture must actually drip body bytes")
                self.wire(server, [self.path(method)])

    def test_disconnection_is_network_error_without_retry(self):
        for method in ("list", "get"):
            with self.subTest(method=method):
                server = self.fixture([Reply(disconnect=True)])
                self.error(lambda: self.invoke(self.client(server), method), "network")
                self.wire(server, [self.path(method)])

    def test_truncated_body_is_invalid_response_without_retry(self):
        for method in ("list", "get"):
            with self.subTest(method=method):
                server = self.fixture([Reply(body=b'{"unfinished":', declared_length=100)])
                self.error(lambda: self.invoke(self.client(server), method), "invalid_response")
                self.wire(server, [self.path(method)])

    # ---- delete and logs (the Python client lacked both) ----

    def receipt(self, key, **extra):
        return {"deployment": {"id": ID, "name": "fixture"},
                "operation": {"id": "op-1", "kind": "delete", "status": "deleting", "idempotencyKey": key}, **extra}

    def test_delete_is_one_keyed_delete_and_returns_the_receipt(self):
        server = self.fixture([json_reply(self.receipt("retry-key-1", deleted={"containers": 2, "images": 1, "volume": True}))])
        result = self.client(server).delete(ID, idempotency_key="retry-key-1")
        self.assertEqual(result, {"deployment": {"id": ID, "name": "fixture"},
                                  "operation": {"id": "op-1", "kind": "delete", "status": "deleting", "idempotencyKey": "retry-key-1"},
                                  "deleted": {"containers": 2, "images": 1, "volume": True}})
        call = server.calls[0]
        self.assertEqual((call["method"], call["path"], call["body"]), ("DELETE", BASE_PATH + COLLECTION + "/" + ID, b""))
        self.assertEqual(call["headers"].get("idempotency-key"), "retry-key-1")
        self.assertEqual(call["headers"].get("authorization"), "Bearer " + TOKEN)
        self.assertNotIn("content-type", call["headers"])

    def test_delete_sends_a_fresh_key_and_checks_it_comes_back(self):
        server = self.fixture()
        client = self.client(server)
        # The fixture cannot echo the fresh key, so a receipt for any other key is refused as not answering this call.
        server.replies.append(json_reply(self.receipt("someone-elses-key")))
        self.error(lambda: client.delete(ID), "invalid_response", message="The control plane returned an invalid delete receipt.")
        self.assertRegex(server.calls[0]["headers"].get("idempotency-key"),
                         r"^omega-delete-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
        failed = self.receipt("k", deleted={"containers": 1})
        failed["operation"].update(status="failed", error="engine down", errorCode="engine_unavailable")
        server.replies.append(json_reply(failed))
        result = client.delete(ID, idempotency_key="k")
        self.assertEqual(result["operation"]["errorCode"], "engine_unavailable")
        self.assertIsNone(result["deleted"])

    def test_delete_refuses_bad_receipts_and_input(self):
        bad = (self.receipt("k", deployment={"id": "other", "name": "fixture"}), self.receipt("k", deployment={"id": ID}),
               {**self.receipt("k"), "operation": {**self.receipt("k")["operation"], "kind": "deploy"}},
               {**self.receipt("k"), "operation": {**self.receipt("k")["operation"], "status": "gone"}},
               {**self.receipt("k"), "operation": {**self.receipt("k")["operation"], "error": 7}}, [], {"deployment": None})
        for body in bad:
            with self.subTest(body=repr(body)):
                server = self.fixture([json_reply(body)])
                self.error(lambda: self.client(server).delete(ID, idempotency_key="k"), "invalid_response")
        server = self.fixture()
        client = self.client(server)
        for args, options in (((("a/b"),), {}), ((7,), {}), ((ID,), {"idempotency_key": ""}), ((ID,), {"idempotency_key": " k"}),
                              ((ID,), {"idempotency_key": "k" * 257}), ((ID,), {"idempotency_key": "a\nb"})):
            with self.subTest(args=args, options=options):
                self.error(lambda: client.delete(*args, **options), "invalid_request")
        self.assertEqual(server.calls, [])

    def test_delete_refusal_is_fixed_and_never_retried(self):
        server = self.fixture([json_reply({"error": {"code": "deployment_busy", "message": BODY_MARKER}}, 409)])
        error = self.error(lambda: self.client(server).delete(ID), "conflict", 409)
        self.assertEqual(error.server_code, "deployment_busy")
        self.assertEqual(len(server.calls), 1)

    def sse(self, *chunks, content_type="text/event-stream; charset=utf-8", **options):
        return Reply(200, b"", {"Content-Type": content_type}, chunks=tuple(chunk.encode("utf-8") for chunk in chunks), **options)

    def test_logs_reads_build_events_to_the_end(self):
        line = lambda seq, text: json.dumps({"seq": seq, "at": "2026-12-14T00:00:00Z", "line": text, "source": "build", "revision": 3})
        server = self.fixture([self.sse(": keepalive\n\n", f"id: 4\nevent: log\ndata: {line(4, 'step one')}\n\n",
                                        # CRLF, a CR alone, and a CRLF split across two chunks all end lines.
                                        f"event: log\r\ndata: {line(5, 'café')}\r", "\n\revent: end\rdata: ",
                                        '{"reason":"complete"}\n\n', "event: log\ndata: {}\n\n", chunked=True)])
        events = self.client(server).logs(ID, source="build", revision=3, after=3)
        self.assertEqual(events, [
            {"kind": "line", "seq": 4, "at": "2026-12-14T00:00:00Z", "line": "step one", "source": "build", "revision": 3},
            {"kind": "line", "seq": 5, "at": "2026-12-14T00:00:00Z", "line": "café", "source": "build", "revision": 3},
            {"kind": "end", "reason": "complete"}])
        call = server.calls[0]
        self.assertEqual((call["method"], call["path"]), ("GET", BASE_PATH + COLLECTION + "/" + ID + "/logs?source=build&revision=3&after=3"))
        self.assertEqual(call["headers"].get("accept"), "text/event-stream")
        self.assertEqual(call["headers"].get("authorization"), "Bearer " + TOKEN)
        self.assertNotIn("idempotency-key", call["headers"])

    def test_logs_reads_runtime_output_without_following(self):
        data = json.dumps({"at": "t", "line": "hello", "source": "runtime"})
        server = self.fixture([self.sse(f"event: log\ndata: {data}\n\nevent: end\ndata: {{\"reason\": \"nothing is running\"}}\n\n"),
                               self.sse("event: end\ndata: not json\n\n")])
        client = self.client(server)
        self.assertEqual(client.logs(ID, source="runtime", tail=20), [
            {"kind": "line", "seq": None, "at": "t", "line": "hello", "source": "runtime", "revision": None},
            {"kind": "end", "reason": "nothing is running"}])
        self.assertEqual(client.logs(ID, source="runtime"), [{"kind": "end", "reason": ""}])
        self.assertEqual([call["path"] for call in server.calls],
                         [BASE_PATH + COLLECTION + "/" + ID + "/logs?source=runtime&follow=false&tail=20",
                          BASE_PATH + COLLECTION + "/" + ID + "/logs?source=runtime&follow=false"])

    def test_logs_refuses_bad_streams(self):
        cases = (("stream_closed", self.sse('event: log\ndata: {"at":"t","line":"x","source":"build"}\n\n')),
                 ("invalid_response", self.sse("event: log\ndata: {\"line\": 1}\n\n")),
                 ("invalid_response", self.sse("event: log\ndata: {\"at\":\"t\",\"line\":\"x\",\"source\":\"other\"}\n\n")),
                 ("invalid_response", self.sse("event: end\ndata: {}\n\n", content_type="application/json")),
                 ("not_found", json_reply({"error": {"code": "deployment_not_found", "message": BODY_MARKER}}, 404)))
        for code, reply in cases:
            with self.subTest(code=code, reply=reply.body or reply.chunks):
                server = self.fixture([reply])
                self.error(lambda: self.client(server).logs(ID, source="build"), code, 404 if code == "not_found" else None)
                self.assertEqual(len(server.calls), 1)

    def test_logs_sends_after_zero_skips_a_bom_and_reports_a_cut_chunked_stream(self):
        server = self.fixture([self.sse(chr(0xFEFF) + "event: end\ndata: {\"reason\":\"complete\"}\n\n")])
        client = self.client(server)
        self.assertEqual(client.logs(ID, source="build", after=0), [{"kind": "end", "reason": "complete"}])
        self.assertEqual(server.calls[0]["path"], BASE_PATH + COLLECTION + "/" + ID + "/logs?source=build&after=0")
        # A chunked stream cut before its terminator needs a raw socket: the fixture always finishes its framing.
        listener = socket.socket()
        listener.bind(("127.0.0.1", 0))
        listener.listen(1)
        self.addCleanup(listener.close)
        def serve():
            connection, _ = listener.accept()
            connection.recv(65_536)
            event = b'event: log\ndata: {"at":"t","line":"x","source":"build"}\n\n'
            connection.sendall(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n"
                               + f"{len(event):x}\r\n".encode() + event + b"\r\n")
            connection.close()
        thread = threading.Thread(target=serve, daemon=True)
        thread.start()
        cut = self.Client(f"http://127.0.0.1:{listener.getsockname()[1]}", TOKEN, timeout=1.5)
        self.error(lambda: cut.logs(ID, source="build"), "stream_closed")
        thread.join(timeout=2)

    def test_logs_bound_one_event_and_the_whole_read(self):
        server = self.fixture([self.sse("event: log\ndata: " + "x" * 1_048_577 + "\n\n")])
        self.error(lambda: self.client(server).logs(ID, source="build"), "invalid_response",
                   message="The control plane returned an invalid log event.")
        stalled = self.fixture([self.sse("event: log\n", chunked=True, stall_after_body=True)])
        started = time.monotonic()
        self.error(lambda: self.client(stalled, timeout=DEADLINE).logs(ID, source="build"), "timeout")
        self.assertLess(time.monotonic() - started, DEADLINE + DEADLINE_MARGIN)

    def test_logs_refuses_bad_input_before_io(self):
        server = self.fixture()
        client = self.client(server)
        for args, options in (((ID,), {"source": "stdout"}), (("a/b",), {"source": "build"}), ((ID,), {"source": "build", "revision": 0}),
                              ((ID,), {"source": "build", "after": -1}), ((ID,), {"source": "runtime", "tail": True}),
                              ((ID,), {"source": "runtime", "tail": "5"})):
            with self.subTest(args=args, options=options):
                self.error(lambda: client.logs(*args, **options), "invalid_request")
        self.assertEqual(server.calls, [])


class JsonResult(unittest.TextTestResult):
    """One report row per unittest case, retaining failures from subtests."""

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
    parser.add_argument("--js-oracle", action="store_true", help="Compare environment names with the built JavaScript SDK")
    args = parser.parse_args()
    if not args.report.is_absolute():
        parser.error("--report must be an absolute path")
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(DeploymentClientTests)
    result = unittest.TextTestRunner(verbosity=2, resultclass=JsonResult).run(suite)
    report = {"evidence": "deterministic-loopback-simulation", "tests_run": result.testsRun,
              "successful": result.wasSuccessful(),
              "counts": {status: sum(case["status"] == status for case in result.cases)
                         for status in ("PASS", "FAIL", "ERROR", "SKIP")}, "cases": result.cases}
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
