"""Comprehensive unit, contract, and live-server integration tests for omega_client.sandbox."""
from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

import omega_client
from omega_client import (
    AsyncSandbox,
    BuiltSandboxImage,
    ExecResult,
    ExecStreamEvent,
    FileEntry,
    FileWatchEvent,
    PortInfo,
    Sandbox,
    SandboxError,
    SandboxImage,
    SandboxInfo,
    SandboxLogEntry,
    SandboxMetrics,
    SnapshotInfo,
    VolumeInfo,
    VolumeMount,
)


class _FakeOmegaSandboxServer:
    """In-process loopback HTTP server faithful to Omega EE `/workspace/sandboxes*` routes."""

    def __init__(self, *, support_watch_sse: bool = True, serve_volumes: bool = True) -> None:
        self.support_watch_sse = support_watch_sse
        self.serve_volumes = serve_volumes
        self.lock = threading.Lock()
        self.requests: list[dict] = []
        self.sandboxes: dict[str, dict] = {}
        self.files: dict[str, dict[str, bytes]] = {}
        self.snapshots: dict[str, dict[str, dict]] = {}
        self.volumes: dict[str, dict] = {}
        self.watch_events: list[dict] = [
            {"seq": 1, "type": "create", "path": "app.py", "isDir": False, "size": 12, "mtimeMs": 1000.0},
            {"seq": 2, "type": "modify", "path": "app.py", "isDir": False, "size": 24, "mtimeMs": 2000.0},
        ]
        self._seq = 0
        self._snap_seq = 0
        self._vol_seq = 0
        outer = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, fmt, *args):  # noqa: A003
                pass

            def _send_json(self, status: int, payload: dict) -> None:
                raw = json.dumps(payload).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def _read_body(self) -> bytes:
                length = int(self.headers.get("Content-Length") or 0)
                return self.rfile.read(length) if length > 0 else b""

            def _record(self, method: str, path: str, body: bytes) -> None:
                with outer.lock:
                    outer.requests.append({
                        "method": method,
                        "path": path,
                        "headers": {k.lower(): v for k, v in self.headers.items()},
                        "body": body,
                    })

            def _check_auth(self) -> bool:
                auth = self.headers.get("Authorization")
                ws = self.headers.get("x-omega-workspace")
                org = self.headers.get("x-omega-org")
                if auth != "Bearer test-token" or ws != "ws_test" or org != "org_test":
                    self._send_json(401, {"error": {"code": "unauthenticated", "message": "Missing auth or scope headers."}})
                    return False
                return True

            def _handle(self, method: str) -> None:
                parsed = urlsplit(self.path)
                path = parsed.path
                query = parse_qs(parsed.query)
                body = self._read_body()
                self._record(method, self.path, body)
                if not self._check_auth():
                    return

                parts = [unquote(p) for p in path.split("/") if p]
                if len(parts) < 2 or parts[0] != "workspace" or parts[1] != "sandboxes":
                    self._send_json(404, {"error": {"code": "not_found", "message": "Not found."}})
                    return

                tail = parts[2:]
                # Volumes endpoints
                if tail and tail[0] == "volumes":
                    if not outer.serve_volumes:
                        # What the released gateway answers: the route is not in
                        # the delegated manifest, phrased as a credential refusal.
                        self._send_json(403, {"error": {
                            "code": "route_not_in_manifest",
                            "message": "The presented credential may not perform this operation.",
                        }})
                        return
                    if len(tail) == 1 and method == "GET":
                        with outer.lock:
                            vols = list(outer.volumes.values())
                        self._send_json(200, {"volumes": vols})
                        return
                    if len(tail) == 1 and method == "POST":
                        data = json.loads(body.decode("utf-8"))
                        with outer.lock:
                            outer._vol_seq += 1
                            vid = f"vol_{outer._vol_seq:024x}"
                            vol = {"id": vid, "name": data["name"], "capacityBytes": data["capacityBytes"], "state": "live"}
                            outer.volumes[vid] = vol
                        self._send_json(201, {"volume": vol})
                        return
                    if len(tail) == 2:
                        vid = tail[1]
                        with outer.lock:
                            vol = outer.volumes.get(vid)
                        if vol is None:
                            self._send_json(404, {"error": {"code": "not_found", "message": "Volume not found."}})
                            return
                        if method == "GET":
                            self._send_json(200, {"volume": vol})
                            return
                        if method == "DELETE":
                            with outer.lock:
                                outer.volumes.pop(vid, None)
                            self._send_json(200, {"deleted": True})
                            return

                # Collection
                if len(tail) == 0:
                    if method == "GET":
                        with outer.lock:
                            items = list(outer.sandboxes.values())
                        self._send_json(200, {"sandboxes": items})
                        return
                    if method == "POST":
                        data = json.loads(body.decode("utf-8")) if body else {}
                        with outer.lock:
                            outer._seq += 1
                            sid = f"sbx_{outer._seq:024x}"
                            rec = {
                                "id": sid,
                                "state": "active",
                                "name": data.get("name", f"sandbox-{outer._seq}"),
                                "template": data.get("template"),
                                "image": data.get("image", "python:3.12-slim"),
                                "network": data.get("network", "none"),
                                "createdAt": "2026-12-01T00:00:00Z",
                                "provider": {
                                    "isolationStatement": "Container isolated: CapDrop=ALL, Seccomp=2, ro-rootfs, network=none.",
                                },
                                "metadata": data.get("metadata", {}),
                                "volumes": data.get("volumes", []),
                            }
                            outer.sandboxes[sid] = rec
                            outer.files[sid] = {}
                            outer.snapshots[sid] = {}
                        self._send_json(201, {"sandbox": rec})
                        return

                sid = tail[0]
                with outer.lock:
                    sbx = outer.sandboxes.get(sid)
                if sbx is None:
                    self._send_json(404, {"error": {"code": "not_found", "message": "Sandbox not found."}})
                    return

                if len(tail) == 1:
                    if method == "GET":
                        self._send_json(200, {"sandbox": sbx})
                        return
                    if method == "DELETE":
                        with outer.lock:
                            outer.sandboxes.pop(sid, None)
                            outer.files.pop(sid, None)
                        self._send_json(200, {"deleted": True})
                        return

                action = tail[1]
                if action == "exec" and method == "POST":
                    data = json.loads(body.decode("utf-8"))
                    cmd = data.get("command", "")
                    if "split-secret" in cmd:
                        # Stream a 45-byte secret 1 byte per SSE event to verify chunk-boundary redaction!
                        secret = "sk-omega-live-9876543210-secret-canary-token!"
                        self.send_response(200)
                        self.send_header("Content-Type", "text/event-stream")
                        self.send_header("Cache-Control", "no-cache")
                        self.send_header("Connection", "close")
                        self.end_headers()
                        self.wfile.write(b'event: started\ndata: {"execId":"exec_split"}\n\n')
                        for ch in f"PREFIX:{secret}:SUFFIX\n":
                            frame = f"event: stdout\ndata: {json.dumps({'data': ch})}\n\n".encode("utf-8")
                            self.wfile.write(frame)
                            self.wfile.flush()
                        self.wfile.write(b'event: exit\ndata: {"exitCode":0,"timedOut":false}\n\n')
                        self.wfile.flush()
                        self.close_connection = True
                        return
                    if "fail-code" in cmd:
                        self.send_response(200)
                        self.send_header("Content-Type", "text/event-stream")
                        self.send_header("Connection", "close")
                        self.end_headers()
                        self.wfile.write(b'event: started\ndata: {"execId":"exec_fail"}\n\n')
                        self.wfile.write(b'event: stdout\ndata: {"data":"partial-out\\n"}\n\n')
                        self.wfile.write(b'event: stderr\ndata: {"data":"boom-err\\n"}\n\n')
                        self.wfile.write(b'event: exit\ndata: {"exitCode":7,"timedOut":false}\n\n')
                        self.wfile.flush()
                        self.close_connection = True
                        return
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.wfile.write(b'event: started\ndata: {"execId":"exec_ok"}\n\n')
                    self.wfile.write(f'event: stdout\ndata: {json.dumps({"data": f"ran:{cmd}\\n"})}\n\n'.encode("utf-8"))
                    self.wfile.write(b'event: exit\ndata: {"exitCode":0,"timedOut":false}\n\n')
                    self.wfile.flush()
                    self.close_connection = True
                    return

                if action in ("pause", "resume", "hibernate") and method == "POST":
                    new_state = {"pause": "paused", "resume": "active", "hibernate": "hibernated"}[action]
                    with outer.lock:
                        sbx["state"] = new_state
                    self._send_json(200, {"sandbox": sbx})
                    return

                if action == "fork" and method == "POST":
                    if body and json.loads(body.decode("utf-8")) != {}:
                        self._send_json(400, {"error": {"code": "validation", "message": "fork requires empty object"}})
                        return
                    with outer.lock:
                        outer._seq += 1
                        fid = f"sbx_{outer._seq:024x}"
                        fork_rec = {**sbx, "id": fid, "name": f"{sbx['name']}-fork"}
                        outer.sandboxes[fid] = fork_rec
                        outer.files[fid] = dict(outer.files[sid])
                        outer.snapshots[fid] = {}
                    self._send_json(201, {"sandbox": fork_rec})
                    return

                if action == "snapshots":
                    if len(tail) == 2 and method == "GET":
                        with outer.lock:
                            snaps = [{k: v for k, v in s.items() if k != "_files"} for s in outer.snapshots[sid].values()]
                        self._send_json(200, {"snapshots": snaps})
                        return
                    if len(tail) == 2 and method == "POST":
                        data = json.loads(body.decode("utf-8")) if body else {}
                        with outer.lock:
                            outer._snap_seq += 1
                            snap_id = f"snap_{outer._snap_seq:024x}"
                            snap = {
                                "id": snap_id,
                                "name": data.get("name", f"snap-{outer._snap_seq}"),
                                "createdAt": "2026-12-01T00:01:00Z",
                                "sizeBytes": sum(len(v) for v in outer.files[sid].values()),
                                "_files": dict(outer.files[sid]),
                            }
                            outer.snapshots[sid][snap_id] = snap
                        self._send_json(201, {"snapshot": {k: v for k, v in snap.items() if k != "_files"}})
                        return
                    if len(tail) == 3 and method == "DELETE":
                        snap_id = tail[2]
                        with outer.lock:
                            outer.snapshots[sid].pop(snap_id, None)
                        self._send_json(200, {"deleted": True})
                        return
                    if len(tail) == 4 and tail[3] == "restore" and method == "POST":
                        snap_id = tail[2]
                        with outer.lock:
                            snap = outer.snapshots[sid].get(snap_id)
                            if snap is None:
                                self._send_json(404, {"error": {"code": "not_found", "message": "Snapshot not found."}})
                                return
                            outer._seq += 1
                            rid = f"sbx_{outer._seq:024x}"
                            restored = {**sbx, "id": rid, "name": f"{sbx['name']}-restored"}
                            outer.sandboxes[rid] = restored
                            outer.files[rid] = dict(snap["_files"])
                            outer.snapshots[rid] = {}
                        self._send_json(201, {"sandbox": restored})
                        return

                if action == "files":
                    if len(tail) == 3 and tail[2] == "watch" and method == "GET":
                        if not outer.support_watch_sse:
                            self._send_json(404, {"error": {"code": "not_found", "message": "Watch route not enabled."}})
                            return
                        self.send_response(200)
                        self.send_header("Content-Type", "text/event-stream")
                        self.send_header("Connection", "close")
                        self.end_headers()
                        for ev in outer.watch_events:
                            self.wfile.write(f"event: {ev['type']}\ndata: {json.dumps(ev)}\n\n".encode("utf-8"))
                            self.wfile.flush()
                        self.close_connection = True
                        return
                    if len(tail) == 2 and method == "GET":
                        prefix = query.get("path", [""])[0].strip("/")
                        with outer.lock:
                            fmap = dict(outer.files[sid])
                        entries = []
                        seen = set()
                        for fpath, content in sorted(fmap.items()):
                            if prefix and not (fpath == prefix or fpath.startswith(prefix + "/")):
                                continue
                            rel = fpath[len(prefix) + 1:] if prefix and fpath.startswith(prefix + "/") else fpath
                            head = rel.split("/", 1)[0]
                            if head in seen:
                                continue
                            seen.add(head)
                            is_dir = "/" in rel
                            full = f"{prefix}/{head}" if prefix else head
                            entries.append({
                                "name": head,
                                "path": full,
                                "kind": "dir" if is_dir else "file",
                                "size": 0 if is_dir else len(content),
                                "mtimeMs": 1000.0 + len(content),
                            })
                        self._send_json(200, {"entries": entries})
                        return
                    rel_path = "/".join(tail[2:])
                    if method == "PUT":
                        data = json.loads(body.decode("utf-8"))
                        raw_bytes = (
                            base64.b64decode(data["content"])
                            if data.get("encoding") == "base64"
                            else str(data["content"]).encode("utf-8")
                        )
                        with outer.lock:
                            outer.files[sid][rel_path] = raw_bytes
                        self._send_json(200, {"file": {"path": rel_path, "size": len(raw_bytes)}})
                        return
                    if method == "GET":
                        with outer.lock:
                            content = outer.files[sid].get(rel_path)
                        if content is None:
                            self._send_json(404, {"error": {"code": "not_found", "message": "File not found."}})
                            return
                        self._send_json(200, {
                            "file": {
                                "path": rel_path,
                                "contentBase64": base64.b64encode(content).decode("ascii"),
                                "size": len(content),
                            }
                        })
                        return
                    if method == "DELETE":
                        recursive = query.get("recursive", ["false"])[0] == "true"
                        with outer.lock:
                            if recursive:
                                outer.files[sid] = {
                                    k: v for k, v in outer.files[sid].items()
                                    if k != rel_path and not k.startswith(rel_path + "/")
                                }
                            else:
                                outer.files[sid].pop(rel_path, None)
                        self._send_json(200, {"deleted": True})
                        return

                if action == "upload" and method == "PUT":
                    rel_path = "/".join(tail[2:])
                    with outer.lock:
                        outer.files[sid][rel_path] = body
                    self._send_json(200, {"path": rel_path, "bytes": len(body)})
                    return

                if action == "download" and method == "GET":
                    rel_path = "/".join(tail[2:])
                    with outer.lock:
                        content = outer.files[sid].get(rel_path)
                    if content is None:
                        self._send_json(404, {"error": {"code": "not_found", "message": "File not found."}})
                        return
                    self.send_response(200)
                    self.send_header("Content-Type", "application/octet-stream")
                    self.send_header("Content-Length", str(len(content)))
                    self.end_headers()
                    self.wfile.write(content)
                    return

                if action == "services":
                    if len(tail) == 2 and method == "GET":
                        self._send_json(200, {"services": [{"id": "svc_web", "name": "web", "port": 3000, "state": "running"}]})
                        return
                    if len(tail) == 4 and tail[3] == "preview-token" and method == "POST":
                        self._send_json(200, {"url": f"https://abc123.preview.omega.test/{tail[2]}", "expiresAt": "2026-12-01T01:00:00Z"})
                        return
                    if len(tail) == 4 and tail[3] == "logs" and method == "GET":
                        self._send_json(200, {"logs": "listening on :3000\nready\n"})
                        return

                if action == "metrics" and method == "GET":
                    self._send_json(200, {
                        "metrics": {
                            "cpu": {"usedPercent": 12.5},
                            "memory": {"usedBytes": 4_194_304, "limitBytes": 536_870_912},
                            "disk": {"usedBytes": 8_192, "limitBytes": 2_147_483_648},
                            "sampledAt": "2026-12-01T00:02:00Z",
                        }
                    })
                    return

                if action == "activity" and method == "GET":
                    self._send_json(200, {
                        "activity": [
                            {"action": "sandbox.created", "at": "2026-12-01T00:00:00Z", "actor": "acct_1", "summary": "created"},
                            {"action": "sandbox.exec", "at": "2026-12-01T00:00:05Z", "actor": "acct_1", "summary": "echo hi"},
                        ]
                    })
                    return

                self._send_json(404, {"error": {"code": "not_found", "message": f"Unhandled {method} {path}"}})

            def do_GET(self): self._handle("GET")
            def do_POST(self): self._handle("POST")
            def do_PUT(self): self._handle("PUT")
            def do_DELETE(self): self._handle("DELETE")

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        self._thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self._thread.start()

    def close(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()


class TestSandboxImage(unittest.TestCase):
    def test_modal_parity_builder_and_deterministic_oci_digest(self) -> None:
        img1 = (
            SandboxImage.from_registry("python:3.12-slim")
            .apt_install("curl", "git", "curl")
            .pip_install("pandas==2.2.3", "numpy==2.1.0")
            .npm_install("tsx")
            .env({"Z_VAR": "last", "A_VAR": "first"}, PYTHONUNBUFFERED="1")
            .workdir("/workspace")
            .copy("src/app.py", "/workspace/app.py")
            .run_commands("python3 --version", "mkdir -p /workspace/out")
            .expose(8000, 3000, 8000)
        )
        # Reordered package/env/port args must yield the exact same canonical Dockerfile & OCI sha256 digest!
        img2 = (
            SandboxImage.from_registry("python:3.12-slim")
            .apt_install(["git", "curl"])
            .pip_install(["numpy==2.1.0", "pandas==2.2.3"])
            .npm_install("tsx")
            .env(PYTHONUNBUFFERED="1", A_VAR="first", Z_VAR="last")
            .workdir("/workspace")
            .copy("src/app.py", "/workspace/app.py")
            .run_commands(["python3 --version", "mkdir -p /workspace/out"])
            .expose(3000, 8000)
        )
        df1 = img1.to_dockerfile()
        df2 = img2.to_dockerfile()
        self.assertEqual(df1, df2)
        self.assertEqual(img1.content_digest(), img2.content_digest())
        self.assertEqual(img1.digest, img1.content_digest())
        self.assertRegex(img1.digest, r"^sha256:[0-9a-f]{64}$")
        self.assertEqual(img1.digest, f"sha256:{hashlib.sha256(df1.encode('utf-8')).hexdigest()}")

        built = img1.build()
        self.assertIsInstance(built, BuiltSandboxImage)
        self.assertEqual(built.base_image, "python:3.12-slim")
        self.assertEqual(built.exposed_ports, (3000, 8000))
        self.assertIn("FROM python:3.12-slim\nENV DEBIAN_FRONTEND=noninteractive\n", df1)
        self.assertIn("apt-get install -y --no-install-recommends 'curl' 'git'", df1)
        self.assertIn("python3 -m pip install --no-cache-dir 'numpy==2.1.0' 'pandas==2.2.3'", df1)
        self.assertIn('ENV A_VAR="first"', df1)
        self.assertIn("WORKDIR /workspace", df1)
        self.assertIn('COPY ["src/app.py","/workspace/app.py"]', df1)
        self.assertIn("RUN python3 --version", df1)
        self.assertIn("EXPOSE 3000 8000", df1)

    def test_immutability_and_convenience_bases(self) -> None:
        base = SandboxImage.debian_slim("3.12")
        branch_a = base.pip_install("pytest")
        branch_b = base.pip_install("httpx")
        self.assertEqual(len(base.steps), 0)
        self.assertNotEqual(branch_a.digest, branch_b.digest)
        self.assertEqual(SandboxImage.node_slim("22").base_image, "node:22-bookworm-slim")
        self.assertEqual(SandboxImage.debian_slim().base_image, "debian:bookworm-slim")

    def test_fail_closed_validation(self) -> None:
        with self.assertRaises(SandboxError):
            SandboxImage.from_registry("python:3.12\nRUN evil")
        with self.assertRaises(SandboxError):
            SandboxImage.from_registry("python:3.12-slim").apt_install()
        with self.assertRaises(SandboxError):
            SandboxImage.from_registry("python:3.12-slim").pip_install("bad;rm -rf /")
        with self.assertRaises(SandboxError):
            SandboxImage.from_registry("python:3.12-slim").workdir("relative/path")
        with self.assertRaises(SandboxError):
            SandboxImage.from_registry("python:3.12-slim").copy("../escape", "/workspace/x")
        with self.assertRaises(SandboxError):
            SandboxImage.from_registry("python:3.12-slim").copy("/etc/passwd", "/workspace/x")
        with self.assertRaises(SandboxError):
            SandboxImage.from_registry("python:3.12-slim").env({"1INVALID": "x"})
        with self.assertRaises(SandboxError):
            SandboxImage.from_registry("python:3.12-slim").env({"GOOD": "line1\nline2"})
        with self.assertRaises(SandboxError):
            SandboxImage.from_registry("python:3.12-slim").run_commands("echo ok\nrm -rf /")
        with self.assertRaises(SandboxError):
            SandboxImage.from_registry("python:3.12-slim").expose(0)
        with self.assertRaises(SandboxError):
            SandboxImage.from_registry("python:3.12-slim").expose(70000)


class TestSandboxSyncAndAsync(unittest.TestCase):
    def setUp(self) -> None:
        self.srv = _FakeOmegaSandboxServer(support_watch_sse=True)
        self.auth = {
            "base_url": self.srv.url,
            "token": "test-token",
            "workspace_id": "ws_test",
            "org_id": "org_test",
        }

    def tearDown(self) -> None:
        self.srv.close()

    def test_exports_from_top_level_package(self) -> None:
        for symbol in ("Sandbox", "AsyncSandbox", "SandboxImage", "SandboxError", "VolumeMount"):
            self.assertTrue(hasattr(omega_client, symbol), f"missing top-level export {symbol}")

    def test_full_sync_lifecycle_context_manager_files_snapshots_fork_volumes(self) -> None:
        img = SandboxImage.from_registry("python:3.12-slim").pip_install("pytest")
        vol = Sandbox.volume_create("shared-data", 16 * 1024 * 1024, **self.auth)
        self.assertIsInstance(vol, VolumeInfo)
        self.assertEqual(vol.state, "live")
        self.assertEqual(len(Sandbox.volume_list(**self.auth)), 1)
        self.assertEqual(Sandbox.volume_get(vol.id, **self.auth).id, vol.id)

        with Sandbox.create(
            name="py-sdk-test",
            image=img,
            volumes=[VolumeMount(id=vol.id, mount_point="/volumes/1", read_only=False)],
            **self.auth,
        ) as sbx:
            sbx_id = sbx.id
            self.assertTrue(sbx_id.startswith("sbx_"))
            listed = Sandbox.list(**self.auth)
            self.assertEqual([s.id for s in listed], [sbx_id])

            # Connect returns an attached handle with auto_stop=False by default
            with Sandbox.connect(sbx_id, **self.auth) as attached:
                self.assertEqual(attached.id, sbx_id)
            self.assertEqual(sbx.info().state, "active")

            # Isolation statement
            stmt = sbx.isolation_statement()
            self.assertIn("CapDrop=ALL", stmt)
            self.assertIn("Seccomp=2", stmt)

            # Live SSE exec + exit code + 1-byte chunk-split secret redaction
            res = sbx.exec("echo hello")
            self.assertIsInstance(res, ExecResult)
            self.assertEqual(res.exit_code, 0)
            self.assertIn("ran:echo hello", res.stdout)

            fail_res = sbx.exec("fail-code")
            self.assertEqual(fail_res.exit_code, 7)
            self.assertIn("partial-out", fail_res.stdout)
            self.assertIn("boom-err", fail_res.stderr)

            secret = "sk-omega-live-9876543210-secret-canary-token!"
            streamed = list(sbx.exec_stream("split-secret", sensitive_values=[secret]))
            joined = "".join(e.data for e in streamed if e.stream == "stdout")
            self.assertNotIn(secret, joined)
            self.assertIn("[REDACTED:SENSITIVE_ENV]", joined)
            self.assertIn("PREFIX:[REDACTED:SENSITIVE_ENV]:SUFFIX", joined)

            # Files: write, read, ls, upload, download, watch, rm
            sbx.files.write("/workspace/hello.txt", "hello omega")
            self.assertEqual(sbx.files.read("hello.txt"), "hello omega")

            payload = bytes(range(256)) * 4
            with tempfile.TemporaryDirectory() as td:
                src_file = Path(td) / "in.bin"
                dst_file = Path(td) / "out.bin"
                src_file.write_bytes(payload)
                sbx.files.upload("data/blob.bin", src_file)
                got = sbx.files.download("data/blob.bin", dest=dst_file)
                self.assertEqual(got, payload)
                self.assertEqual(dst_file.read_bytes(), payload)

            entries = sbx.files.ls("")
            self.assertEqual({e.name for e in entries}, {"hello.txt", "data"})
            watched = list(sbx.files.watch(""))
            self.assertEqual([(w.type, w.path) for w in watched], [("create", "app.py"), ("modify", "app.py")])

            sbx.files.rm("hello.txt")
            self.assertEqual({e.name for e in sbx.files.ls("")}, {"data"})

            # Pause -> Resume -> Hibernate -> Resume
            self.assertEqual(sbx.pause().state, "paused")
            self.assertEqual(sbx.resume().state, "active")
            self.assertEqual(sbx.hibernate().state, "hibernated")
            self.assertEqual(sbx.resume().state, "active")

            # Snapshots + restore + delete + fork
            snap = sbx.snapshot_create("v1")
            self.assertIsInstance(snap, SnapshotInfo)
            self.assertEqual([s.id for s in sbx.snapshot_list()], [snap.id])
            restored = sbx.snapshot_restore(snap.id)
            assert isinstance(restored, Sandbox)
            self.assertEqual(restored.files.download("data/blob.bin"), payload)
            restored.stop()
            self.assertTrue(sbx.snapshot_delete(snap.id))
            self.assertEqual(sbx.snapshot_list(), [])

            forked = sbx.fork()
            assert isinstance(forked, Sandbox)
            self.assertEqual(forked.files.download("data/blob.bin"), payload)
            forked.stop()

            # Ports, preview URL, metrics, logs
            ports = sbx.ports()
            self.assertEqual(len(ports), 1)
            self.assertEqual(ports[0].port, 3000)
            preview = sbx.preview_url(3000)
            self.assertIn("https://", preview["url"])

            metrics = sbx.metrics()
            self.assertIsInstance(metrics, SandboxMetrics)
            self.assertEqual(metrics.cpu_percent, 12.5)
            self.assertEqual(metrics.memory_used_bytes, 4_194_304)

            logs = sbx.logs()
            self.assertEqual(len(logs), 2)
            self.assertEqual(logs[0].action, "sandbox.created")
            svc_logs = sbx.logs(service_id="svc_web")
            self.assertEqual(len(svc_logs), 2)

        # Context manager exit must have auto-stopped the sandbox
        self.assertEqual(Sandbox.list(**self.auth), [])
        self.assertTrue(Sandbox.volume_delete(vol.id, **self.auth))
        self.assertEqual(Sandbox.volume_list(**self.auth), [])

    def test_watch_polling_fallback_when_sse_route_absent(self) -> None:
        poll_srv = _FakeOmegaSandboxServer(support_watch_sse=False)
        try:
            auth = {**self.auth, "base_url": poll_srv.url}
            with Sandbox.create(name="poll-watch", **auth) as sbx:
                events: list[FileWatchEvent] = []
                stop = threading.Event()

                def writer() -> None:
                    time.sleep(0.06)
                    sbx.files.write("note.txt", "v1")
                    time.sleep(0.08)
                    sbx.files.write("note.txt", "v1-updated")
                    time.sleep(0.08)
                    sbx.files.rm("note.txt")
                    time.sleep(0.08)
                    stop.set()

                t = threading.Thread(target=writer)
                t.start()
                for ev in sbx.files.watch("", poll_interval=0.03, timeout=2.0, stop_event=stop):
                    events.append(ev)
                t.join()
                self.assertEqual([(e.type, e.path) for e in events], [
                    ("create", "note.txt"),
                    ("modify", "note.txt"),
                    ("delete", "note.txt"),
                ])
        finally:
            poll_srv.close()

    def test_async_sandbox_context_manager_and_streaming(self) -> None:
        async def run() -> None:
            async with AsyncSandbox.create(name="async-test", **self.auth) as sbx:
                self.assertTrue(sbx.id.startswith("sbx_"))
                res = await sbx.exec("echo async-ok")
                self.assertEqual(res.exit_code, 0)
                self.assertIn("ran:echo async-ok", res.stdout)

                chunks = []
                async for ev in sbx.exec_stream("echo stream-async"):
                    chunks.append(ev)
                self.assertTrue(any(e.event == "exit" and e.exit_code == 0 for e in chunks))

                await sbx.files.write("async.txt", "hello async")
                self.assertEqual(await sbx.files.read("async.txt"), "hello async")
                await sbx.files.upload("bin.dat", b"\x00\x01\x02\x03")
                self.assertEqual(await sbx.files.download("bin.dat"), b"\x00\x01\x02\x03")

                watch_evs = []
                async for wev in sbx.files.watch(""):
                    watch_evs.append(wev)
                self.assertEqual(len(watch_evs), 2)

                self.assertEqual((await sbx.pause()).state, "paused")
                self.assertEqual((await sbx.resume()).state, "active")
                self.assertEqual((await sbx.hibernate()).state, "hibernated")
                self.assertEqual((await sbx.resume()).state, "active")
                self.assertIn("CapDrop=ALL", await sbx.isolation_statement())
                self.assertEqual((await sbx.metrics()).cpu_percent, 12.5)
                self.assertEqual(len(await sbx.ports()), 1)
                self.assertEqual(len(await sbx.logs()), 2)

            self.assertEqual(await AsyncSandbox.list(**self.auth), [])

        asyncio.run(run())

    def test_url_and_path_security_checks(self) -> None:
        with self.assertRaises(SandboxError):
            Sandbox.list(base_url="http://example.com", token="x")
        with self.assertRaises(SandboxError):
            Sandbox.list(base_url="https://user:pass@example.com", token="x")
        with Sandbox.create(name="sec-check", **self.auth) as sbx:
            with self.assertRaises(SandboxError):
                sbx.files.read("../../etc/passwd")
            with self.assertRaises(SandboxError):
                sbx.files.write("../escape.txt", "bad")


class TestSharedVolumesUnavailable(unittest.TestCase):
    """deployments without a volume backend get a clear, typed error."""

    def setUp(self) -> None:
        self.srv = _FakeOmegaSandboxServer(serve_volumes=False)
        self.auth = {
            "base_url": self.srv.url,
            "token": "test-token",
            "workspace_id": "ws_test",
            "org_id": "org_test",
        }

    def tearDown(self) -> None:
        self.srv.close()

    def _assert_unavailable(self, ctx) -> None:
        err = ctx.exception
        self.assertEqual(err.code, "volumes_unavailable")
        self.assertEqual(err.status, 403)
        self.assertIn("not available on this deployment", str(err))
        self.assertNotIn("credential", str(err))
        self.assertEqual(err.detail.get("upstream_code"), "route_not_in_manifest")

    def test_sync_volume_methods_raise_volumes_unavailable(self) -> None:
        calls = [
            lambda: Sandbox.volume_create("v", 1048576, **self.auth),
            lambda: Sandbox.volume_list(**self.auth),
            lambda: Sandbox.volume_get("vol_1", **self.auth),
            lambda: Sandbox.volume_delete("vol_1", **self.auth),
        ]
        for call in calls:
            with self.assertRaises(SandboxError) as ctx:
                call()
            self._assert_unavailable(ctx)

    def test_async_volume_methods_raise_volumes_unavailable(self) -> None:
        async def run() -> None:
            with self.assertRaises(SandboxError) as ctx:
                await AsyncSandbox.volume_list(**self.auth)
            self._assert_unavailable(ctx)
            with self.assertRaises(SandboxError) as ctx:
                await AsyncSandbox.volume_create("v", 1048576, **self.auth)
            self._assert_unavailable(ctx)

        asyncio.run(run())

    def test_real_volume_not_found_and_auth_errors_are_not_rewritten(self) -> None:
        srv = _FakeOmegaSandboxServer(serve_volumes=True)
        try:
            auth = dict(self.auth, base_url=srv.url)
            with self.assertRaises(SandboxError) as ctx:
                Sandbox.volume_get("vol_missing", **auth)
            self.assertEqual(ctx.exception.code, "not_found")
            self.assertEqual(ctx.exception.status, 404)
            with self.assertRaises(SandboxError) as ctx:
                Sandbox.volume_list(**dict(auth, token="wrong-token"))
            self.assertEqual(ctx.exception.code, "unauthenticated")
        finally:
            srv.close()

    def test_non_volume_routes_keep_their_own_errors(self) -> None:
        with self.assertRaises(SandboxError) as ctx:
            Sandbox.connect("sbx_missing", **self.auth)
        self.assertNotEqual(ctx.exception.code, "volumes_unavailable")


class TestLiveOmegaEeIntegration(unittest.TestCase):
    """Real-server integration test against a live hosted Omega daemon when OMEGA_SANDBOX_LIVE_URL is set."""

    @unittest.skipUnless(os.environ.get("OMEGA_SANDBOX_LIVE_URL"), "Set OMEGA_SANDBOX_LIVE_URL to run live hosted sandbox E2E")
    def test_live_omega_ee_end_to_end(self) -> None:
        auth = {
            "base_url": os.environ["OMEGA_SANDBOX_LIVE_URL"],
            "token": os.environ["OMEGA_SANDBOX_LIVE_TOKEN"],
            "workspace_id": os.environ["OMEGA_SANDBOX_LIVE_WORKSPACE"],
            "org_id": os.environ["OMEGA_SANDBOX_LIVE_ORG"],
        }
        img = SandboxImage.from_registry("python:3.12-slim").pip_install("pytest")
        self.assertRegex(img.digest, r"^sha256:[0-9a-f]{64}$")

        with Sandbox.create(name="live-py-sdk-e2e", **auth) as sbx:
            self.assertTrue(sbx.id.startswith("sbx_"))
            stmt = sbx.isolation_statement()
            self.assertTrue(len(stmt) > 10)

            res = sbx.exec("echo LIVE_PY_SDK_OK")
            self.assertEqual(res.exit_code, 0)
            self.assertIn("LIVE_PY_SDK_OK", res.stdout)

            sbx.files.write("hello.txt", "omega-live-file")
            self.assertEqual(sbx.files.read("hello.txt"), "omega-live-file")

            blob = os.urandom(2048)
            sbx.files.upload("blob.bin", blob)
            self.assertEqual(sbx.files.download("blob.bin"), blob)
            self.assertTrue(any(e.name == "blob.bin" for e in sbx.files.ls("")))

            snap = sbx.snapshot_create("live-snap")
            self.assertTrue(any(s.id == snap.id for s in sbx.snapshot_list()))
            restored = sbx.snapshot_restore(snap.id)
            assert isinstance(restored, Sandbox)
            try:
                self.assertEqual(restored.files.download("blob.bin"), blob)
            finally:
                restored.stop()
            self.assertTrue(sbx.snapshot_delete(snap.id))

            forked = sbx.fork()
            assert isinstance(forked, Sandbox)
            try:
                self.assertEqual(forked.files.download("blob.bin"), blob)
            finally:
                forked.stop()

            self.assertIsNotNone(sbx.metrics().sampled_at)
            self.assertGreater(len(sbx.logs()), 0)

            sbx.hibernate()
            sbx.resume()
            self.assertEqual(sbx.files.read("hello.txt"), "omega-live-file")


if __name__ == "__main__":
    # Support `--report <path>` when invoked by run-ci.mjs
    args = []
    report_path = None
    it = iter(sys.argv[1:])
    for arg in it:
        if arg == "--report":
            report_path = next(it, None)
        else:
            args.append(arg)
    suite = unittest.defaultTestLoader.loadTestsFromModule(sys.modules[__name__])
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    if report_path:
        Path(report_path).write_text(json.dumps({
            "tests": result.testsRun,
            "failures": len(result.failures),
            "errors": len(result.errors),
            "skipped": len(result.skipped),
            "ok": result.wasSuccessful(),
        }, indent=2))
    sys.exit(0 if result.wasSuccessful() else 1)
