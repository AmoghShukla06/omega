"""``Sandbox.list(metadata=...)`` filters by label and ``SandboxInfo.metadata`` carries them."""

from __future__ import annotations

import asyncio
import json
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

SRC = Path(__file__).resolve().parents[1] / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from omega_client import AsyncSandbox, Sandbox  # noqa: E402

SANDBOXES = [
    {"id": "sbx_0123456789abcdef01234567", "state": "running", "metadata": {"team": "eval", "env": "dev"}},
    {"id": "sbx_89abcdef0123456789abcdef", "state": "running", "metadata": {"team": "infra", "count": 3}},
    {"id": "sbx_fedcba9876543210fedcba98", "state": "running"},
]


class _Server:
    def __init__(self, *, server_filters: bool) -> None:
        self.queries: list[dict[str, list[str]]] = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):  # noqa: A003
                pass

            def do_GET(self) -> None:  # noqa: N802
                parsed = urlsplit(self.path)
                query = parse_qs(parsed.query)
                outer.queries.append(query)
                items = SANDBOXES
                if server_filters:
                    for pair in query.get("metadata", []):
                        key, _, value = pair.partition("=")
                        items = [s for s in items if (s.get("metadata") or {}).get(key) == value]
                raw = json.dumps({"sandboxes": items}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()


class SandboxMetadataFilterTest(unittest.TestCase):
    def _auth(self, srv: _Server) -> dict:
        return {"base_url": srv.url, "token": "t", "workspace_id": "ws", "org_id": "org"}

    def test_list_sends_filter_and_returns_matching_labels(self) -> None:
        srv = _Server(server_filters=True)
        self.addCleanup(srv.close)
        listed = Sandbox.list(metadata={"team": "eval"}, **self._auth(srv))
        self.assertEqual([s.id for s in listed], [SANDBOXES[0]["id"]])
        self.assertEqual(listed[0].metadata, {"team": "eval", "env": "dev"})
        self.assertEqual(srv.queries[-1], {"metadata": ["team=eval"]})

    def test_list_filters_even_when_server_ignores_query(self) -> None:
        srv = _Server(server_filters=False)
        self.addCleanup(srv.close)
        listed = Sandbox.list(metadata={"team": "infra"}, **self._auth(srv))
        self.assertEqual([s.id for s in listed], [SANDBOXES[1]["id"]])
        # Non-string label values are dropped from SandboxInfo.metadata.
        self.assertEqual(listed[0].metadata, {"team": "infra"})
        both = Sandbox.list(metadata={"team": "eval", "env": "dev"}, **self._auth(srv))
        self.assertEqual([s.id for s in both], [SANDBOXES[0]["id"]])
        self.assertEqual(Sandbox.list(metadata={"team": "eval", "env": "prod"}, **self._auth(srv)), [])

    def test_list_without_filter_sends_no_query_and_defaults_metadata(self) -> None:
        srv = _Server(server_filters=True)
        self.addCleanup(srv.close)
        listed = Sandbox.list(**self._auth(srv))
        self.assertEqual(len(listed), 3)
        self.assertEqual(listed[2].metadata, {})
        self.assertEqual(srv.queries[-1], {})

    def test_async_list_forwards_metadata(self) -> None:
        srv = _Server(server_filters=False)
        self.addCleanup(srv.close)
        listed = asyncio.run(AsyncSandbox.list(metadata={"team": "eval"}, **self._auth(srv)))
        self.assertEqual([s.id for s in listed], [SANDBOXES[0]["id"]])

    def test_empty_key_is_rejected_before_any_request(self) -> None:
        srv = _Server(server_filters=True)
        self.addCleanup(srv.close)
        with self.assertRaises(ValueError):
            Sandbox.list(metadata={"": "x"}, **self._auth(srv))
        self.assertEqual(srv.queries, [])


if __name__ == "__main__":
    unittest.main()
