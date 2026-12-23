import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from omega_client import connectors  # noqa: E402

KEY = "stub-credential"


class _Stub:
    """A local server that answers each path from ``answers``, or with 200, and records what it was sent."""

    def __init__(self, host: str) -> None:
        self.seen: list = []
        self.headers: list = []
        self.answers: dict = {}
        stub = self

        class Handler(BaseHTTPRequestHandler):
            def _answer(self) -> None:
                self.rfile.read(int(self.headers.get("content-length") or 0))
                stub.seen.append((self.command, self.path.split("?")[0], KEY in str(self.headers)))
                stub.headers.append(list(self.headers.keys()))
                status, location = stub.answers.get(self.path.split("?")[0], (200, None))
                body = b"" if location else b'{"answered": true}'
                self.send_response(status)
                if location:
                    self.send_header("location", location)
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            do_GET = do_POST = _answer

            def log_message(self, *_args: object) -> None:
                pass

        self.server = ThreadingHTTPServer((host, 0), Handler)
        self.url = f"http://{host}:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


class ConnectorRedirectTest(unittest.TestCase):
    def setUp(self) -> None:
        self.home, self.other = _Stub("127.0.0.1"), _Stub("localhost")
        self.addCleanup(self.home.close)
        self.addCleanup(self.other.close)
        # The stubs are on loopback, which a connector never calls.
        patched = mock.patch.object(connectors, "assert_safe_outbound_url")
        patched.start()
        self.addCleanup(patched.stop)
        self.catalog = connectors.create_connector_client().catalog
        self.tools = {
            "Authorization": ("github.list_issues", {"owner": "o", "repo": "r"}, "/repos/o/r/issues"),
            "a header of its own": self._api_key_tool(),
        }

    def _api_key_tool(self) -> tuple:
        for conn in self.catalog.connectors:
            if conn["authScheme"] != "api_key" or conn.get("authSpec", {}).get("queryParam"):
                continue
            if conn.get("authSpec", {}).get("header", "X-API-Key").lower() == "authorization":
                continue
            for tool in conn["tools"]:
                if tool["http"]["method"] == "GET" and "{" not in tool["http"]["path"] and not tool["inputSchema"].get("required"):
                    return tool["fullName"], {}, tool["http"]["path"]
        raise AssertionError("no such connector")

    def _call(self, name: str, args: dict) -> dict:
        return self.catalog.execute_tool(
            name, args, auth={"accessToken": KEY, "apiKey": KEY}, dry_run=False, base_url_override=self.home.url
        )

    def test_a_file_on_another_host_comes_back_without_the_key(self) -> None:
        for what, (name, args, path) in self.tools.items():
            for status in (301, 302, 303, 307):
                for target in (self.other.url, self.other.url.replace("localhost", "127.0.0.1")):
                    with self.subTest(what, status=status, target=target):
                        self.home.seen.clear()
                        self.other.seen.clear()
                        self.other.headers.clear()
                        self.home.answers = {path: (status, f"{target}/file?signature=for-this-file")}
                        self.assertEqual(self._call(name, args)["data"], {"answered": True})
                        self.assertEqual(self.home.seen, [("GET", path, True)])
                        self.assertEqual(self.other.seen, [("GET", "/file", False)])
                        sent = {header.lower() for header in self.other.headers[0]}
                        self.assertLessEqual(sent, {"host", "connection", "accept-encoding", "accept", "user-agent"})

    def test_the_key_does_not_come_back_with_a_way_back(self) -> None:
        name, args, path = self.tools["a header of its own"]
        self.home.answers = {path: (302, f"{self.other.url}/file")}
        self.other.answers = {"/file": (302, f"{self.home.url}/again")}
        self.assertTrue(self._call(name, args)["ok"])
        self.assertEqual(self.home.seen, [("GET", path, True), ("GET", "/again", False)])

    def test_what_is_refused(self) -> None:
        handler = connectors._SameHostRedirect()
        for url, target, data in (
            ("https://a.example/x?api_key=k1", "https://b.example/y?api_key=k1", None),
            ("https://a.example/x?accessToken=secret-part", "https://b.example/secret-part", None),
            ("https://a.example/x", "https://b.example/y", b"{}"),
            ("https://a.example/x", "ftp://b.example/y", None),
        ):
            with self.subTest(url=url, target=target):
                request = connectors.urllib.request.Request(url, data=data, headers={"X-API-Key": KEY})
                with self.assertRaises(connectors.ConnectorSecurityError) as caught:
                    handler.redirect_request(request, mock.Mock(), 302, "", {}, target)
                self.assertEqual(caught.exception.code, "REDIRECT_REFUSED")
                self.assertNotIn("secret-part", str(caught.exception))

    def test_the_address_check_of_the_first_request_holds_for_the_next(self) -> None:
        name, args, path = self.tools["Authorization"]
        connectors.assert_safe_outbound_url.side_effect = [None, connectors.ConnectorSecurityError("SSRF_BLOCKED", "blocked")]
        self.home.answers = {path: (302, f"{self.other.url}/file")}
        with self.assertRaises(connectors.ConnectorSecurityError) as caught:
            self._call(name, args)
        self.assertEqual(caught.exception.code, "SSRF_BLOCKED")
        self.assertEqual(self.other.seen, [])

    def test_an_ordinary_query_may_be_repeated_and_a_key_the_tool_put_there_not(self) -> None:
        handler = connectors._SameHostRedirect()
        for asked, target, key, followed in (
            ("q=hello+world", "https://b.example/x?q=hello+world", None, True),
            ("page=2&author=ann&keyword=k", "https://b.example/x?page=2&author=ann&keyword=k", None, True),
            ("file=report-2026.pdf", "https://b.example/bucket/report-2026.pdf?sig=s", None, True),
            ("code=k-1", "https://b.example/x?code=k-1", "k-1", False),
            ("code=k-1", "https://b.example/x?other=k-1", "k-1", False),
            ("code=k%2F1", "https://b.example/x?to=https%3A%2F%2Fc.example%2F%3Fa%3Dk%252F1", "k/1", False),
            ("code=k-1", "https://b.example/k-1/x", "k-1", False),
        ):
            with self.subTest(target=target):
                request = connectors.urllib.request.Request(f"https://a.example/x?{asked}")
                request._omega_keys = [key] if key else []
                call = lambda: handler.redirect_request(request, mock.Mock(), 302, "", {}, target)  # noqa: E731
                if followed:
                    self.assertEqual(call().full_url, target)
                else:
                    self.assertRaises(connectors.ConnectorSecurityError, call)

    def test_the_key_a_connector_puts_in_the_query_is_known(self) -> None:
        name, args, path = self.tools["a header of its own"]
        connector = self.catalog._by_slug[name.split("__")[0].split(".")[0]]
        with mock.patch.dict(connector, {"authSpec": {"queryParam": "team"}}):
            self.home.answers = {path: (302, f"{self.other.url}/x?again={KEY}")}
            with self.assertRaises(connectors.ConnectorSecurityError) as caught:
                self._call(name, args)
        self.assertNotIn(KEY, str(caught.exception))
        self.assertEqual(self.other.seen, [])

    def test_a_user_name_is_refused(self) -> None:
        name, args, path = self.tools["Authorization"]
        self.home.answers = {path: (302, self.home.url.replace("//", "//user:secret-part@") + "/moved")}
        with self.assertRaises(connectors.ConnectorSecurityError) as caught:
            self._call(name, args)
        self.assertNotIn("secret-part", str(caught.exception))
        self.assertEqual(len(self.home.seen), 1)

    def test_a_long_answer_that_redirects_to_itself(self) -> None:
        name, args, path = self.tools["Authorization"]
        left = [12]

        class Answers(dict):
            def get(self, _path: str, _default: object = None) -> tuple:
                left[0] -= 1
                return (303, path) if left[0] >= 0 else (200, None)

        self.home.answers = Answers()
        self.assertTrue(self._call(name, args)["ok"])
        self.assertEqual(len(self.home.seen), 13)

    def test_a_redirect_on_the_same_address_is_followed(self) -> None:
        for what, (name, args, path) in self.tools.items():
            for status in (301, 302, 303, 307):
                with self.subTest(what, status=status):
                    self.home.seen.clear()
                    self.home.answers = {path: (status, "/moved")}
                    result = self._call(name, args)
                    self.assertEqual((result["ok"], result["data"]), (True, {"answered": True}))
                    self.assertEqual(self.home.seen, [("GET", path, True), ("GET", "/moved", True)])

    def test_a_circle_ends(self) -> None:
        name, args, path = self.tools["Authorization"]
        self.home.answers = {path: (302, path)}
        self.assertFalse(self._call(name, args)["ok"])
        self.assertLessEqual(len(self.home.seen), 21)

    def test_http_to_https_on_the_same_host_name(self) -> None:
        handler = connectors._SameHostRedirect()
        for url, target, with_key in (
            ("http://a.example/x", "https://a.example/y", True),
            ("http://a.example:8080/x", "https://A.example:8443/y", True),
            ("http://a.example/x", "http://a.example:80/y", True),
            ("https://a.example/x", "https://a.example:8443/y", False),
            ("http://a.example/x", "https://b.a.example/y", False),
            ("https://a.example/x", "http://a.example/y", False),
            ("https://a.example/x", "http://b.example/y", False),
        ):
            with self.subTest(url=url, target=target):
                request = connectors.urllib.request.Request(url, headers={"X-API-Key": KEY})
                following = handler.redirect_request(request, mock.Mock(), 302, "", {}, target)
                self.assertEqual(following.full_url, target)
                self.assertEqual(KEY in str(following.headers), with_key)
        request = connectors.urllib.request.Request("http://a.example/x", headers={"X-API-Key": KEY})
        with self.assertRaises(connectors.ConnectorSecurityError):
            handler.redirect_request(request, mock.Mock(), 302, "", {}, "https://a.example:port/y")


if __name__ == "__main__":
    unittest.main()
