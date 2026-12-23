"""Create, read, roll back and delete deployments, and read their logs, on an Omega control plane with the standard library.

Each call is one request under a total deadline. Redirects, proxies and cookies are never used, and errors carry fixed
messages that never repeat the token or the control plane's answer. With region=, the control plane is the one
OMEGA_DEPLOY_REGION_ENDPOINTS names for that region, as for `omega deploy --region`.
"""
import base64
import codecs
import hashlib
import io
import ipaddress
import json
import logging
import math
import os
import re
import socket
import ssl
import threading
import time
import uuid
from http.client import HTTPConnection, HTTPException, HTTPResponse, IncompleteRead
from urllib.parse import quote, unquote, urlsplit

_LOG = logging.getLogger(__name__)
_COLLECTION, _ANSWER_LIMIT, _SAFE, _MAX_TIMEOUT = "/workspace/deployments", 1_048_576, 2 ** 53 - 1, 2_147_483.647
_REFUSAL_LIMIT, _CODE, _FRAGMENT = 65_536, re.compile(r"[a-z][a-z0-9_]{0,63}"), 4
# One log event (as in the JavaScript client), and a whole log read, may hold at most this many characters.
_EVENT_LIMIT, _LOG_LIMIT = 1_048_576, 16_777_216
_LOG_SOURCES, _DELETION_STATUSES = ("build", "runtime"), ("deleting", "completed", "failed")
_ID, _REGION, _REGIONS = re.compile(r"[A-Za-z0-9_-]{1,128}"), re.compile(r"[a-z]{2,8}"), "OMEGA_DEPLOY_REGION_ENDPOINTS"
_NAME, _ENV_NAME, _DIGEST = re.compile(r"[a-z][a-z0-9-]{0,39}"), re.compile(r"[A-Za-z_][A-Za-z0-9_]*"), re.compile(r"[a-f0-9]{64}")
_IMAGE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/-]*@sha256:[a-f0-9]{64}")
# Match deployEnvNameProblem in packages/agent-server/src/deploy/protocol.ts.
_RESERVED = frozenset(("OMEGA_SERVE_TOKEN", "OMEGA_DEPLOY_NAME", "OMEGA_DEPLOY_REVISION", "OMEGA_DEPLOY_PUBLIC_ORIGIN",
                       "OMEGA_RUN_EVENTS_URL", "OMEGA_RUN_EVENTS_KEY_ID", "OMEGA_RUN_EVENTS_SECRET_FILE",
                       "OMEGA_RUN_EVENTS_SECRET", "OMEGA_PLATFORM_CREDENTIAL_DIGEST", "OMEGA_REVISION_CONTROL_DIGEST",
                       "OMEGA_LAYOUT_H_CHILD_IDENTITY"))
_PROXY_NAMES = frozenset(("http_proxy", "https_proxy", "no_proxy", "all_proxy"))
_STATUSES = ("queued", "building", "deploying", "live", "failed")
_REFUSALS = {400: ("bad_request", ": it did not accept the request."), 401: ("unauthorized", ": the token was not accepted."),
             403: ("forbidden", ": this token may not do that."), 404: ("not_found", ": no such deployment or revision."),
             409: ("conflict", ": the deployment changed or is busy; read it again and retry."),
             429: ("rate_limited", ": too many requests; try again later."),
             503: ("unavailable", ": deployments are not available on this control plane right now.")}

class DeploymentClientError(Exception):
    """code is the category; a refusal also carries the control plane's own plain error code (never one holding the
    token), the live revision a refused change reports, and how many seconds to wait before retrying, when it sent them.
    A wrong_region refusal names the requested region and, when the control plane knows it, that region's endpoint: a
    referral to check and add to OMEGA_DEPLOY_REGION_ENDPOINTS, never followed."""
    def __init__(self, code, message, status=None, *, server_code=None, live_revision=None, retry_after_seconds=None,
                 requested_region=None, endpoint=None):
        super().__init__(message)
        self.code, self.status = code, status
        self.server_code, self.live_revision, self.retry_after_seconds = server_code, live_revision, retry_after_seconds
        self.requested_region, self.endpoint = requested_region, endpoint

def _invalid(what): return DeploymentClientError("invalid_response", f"The control plane returned an invalid {what}.")
def _request(message): return DeploymentClientError("invalid_request", message)
def _text(value): return value if isinstance(value, str) else None
def _obj(value): return value if isinstance(value, dict) else {}
def _pick(value, allowed): return value if value in allowed else "unknown"
def _no_constant(_name): raise ValueError()

def _refusal_facts(raw, retry_header, token):
    """The facts a refusal may add, read as the JavaScript client reads them; the body's message is never used."""
    try:
        parsed = json.loads(raw.decode("utf-8", "replace")) if len(raw) <= _REFUSAL_LIMIT else None
    except (ValueError, RecursionError):
        parsed = None
    top = _obj(parsed)
    nested = _obj(top.get("error"))
    detail = nested["detail"] if isinstance(nested.get("detail"), dict) else _obj(top.get("detail"))
    server = next((v for v in (nested.get("code"), top.get("code")) if isinstance(v, str) and _CODE.fullmatch(v) and _sent_token(token) not in v), None)
    retry = int(retry_header) if retry_header and len(retry_header) <= 6 and retry_header.isascii() and retry_header.isdigit() else None
    retry = next((v for v in (_whole(h.get("retryAfterSeconds"), 0) for h in (top, nested, detail)) if v is not None), retry)
    referral = None
    if nested.get("code") == "wrong_region":  # only names a region and an endpoint that are safe to print
        place, requested = _obj(nested.get("detail")).get("endpoint"), _obj(nested.get("detail")).get("requestedRegion")
        place = _referral_endpoint(place, token)
        referral = (requested if isinstance(requested, str) and _REGION.fullmatch(requested) and not _token_label(requested, token) else None, place)
    return server, _whole(detail.get("liveRevision"), 1), retry, referral

def _endpoint_ok(value):
    """A region endpoint as `omega deploy` accepts one: https, or http to 127.0.0.1, [::1] or localhost; no credentials,
    query, fragment, whitespace, backslash or control character."""
    if not isinstance(value, str) or re.search(r"[\s\\?#\x00-\x1f\x7f]", value) or re.match(r"(?i)https?://[^/]*@", value) \
            or not re.match(r"(?i)https?://[^/]", value):
        return False
    try:
        parsed = urlsplit(value)
        parsed.port  # an out-of-range or non-numeric port raises here
    except ValueError:
        return False
    return bool(parsed.hostname) and (parsed.scheme == "https" or parsed.hostname in ("127.0.0.1", "::1", "localhost"))

def _region_endpoints():
    """OMEGA_DEPLOY_REGION_ENDPOINTS, the trusted region-to-endpoint map; the whole map is checked whenever it is set."""
    raw = os.environ.get(_REGIONS)
    if raw is None:
        return {}
    try:
        endpoints = json.loads(raw, parse_constant=_no_constant)
        valid = isinstance(endpoints, dict) and all(_REGION.fullmatch(name) and _endpoint_ok(url) for name, url in endpoints.items())
    except (ValueError, RecursionError):
        valid = False
    if not valid:
        raise _request(f"{_REGIONS} must be a JSON object of lowercase region names and HTTPS endpoints (HTTP only for loopback), "
                       "without credentials, query, fragment or whitespace.")
    return endpoints

def _base(url):
    """(https, host, port, path prefix, origin) of a control-plane URL this client may call, or None."""
    try:
        parsed = urlsplit(url)
        host, port = parsed.hostname, parsed.port
        valid = not (parsed.scheme not in ("http", "https") or not host or parsed.username is not None or parsed.password is not None
                     or parsed.query or parsed.fragment or re.search(r"[\x00-\x20\x7f\\]", url)
                     or (parsed.scheme == "http" and host != "localhost" and not ipaddress.ip_address(host).is_loopback))
    except (ValueError, TypeError, AttributeError):
        valid = False
    if not valid:
        return None
    https = parsed.scheme == "https"
    return https, host, port or (443 if https else 80), quote(parsed.path.rstrip("/"), safe="/%!$&'()*+,;=:@"), f"{parsed.scheme}://{parsed.netloc}"

def _conflict(server, live):
    if server == "revision_conflict":
        return (": nothing is live to roll back from, or that revision never went live; only a revision that served before can be rolled back to."
                if live is None else f": revision {live} is live now; read the deployment again and decide again.")
    if server == "deployment_busy":
        return ": another change to this deployment is running; try again shortly."
    return ": the deployment changed or is busy; read it again and retry."

def _left(end):
    left = end - time.monotonic()
    if left <= 0:
        raise TimeoutError()
    return left

def _resolve(host, port, end):
    """getaddrinfo has no timeout: resolve in a daemon thread and wait only for what is left of the deadline.
    A late answer is dropped with the thread, so it never opens a connection."""
    answer, done = [], threading.Event()
    def work():
        try:
            answer.append(socket.getaddrinfo(host, port, type=socket.SOCK_STREAM))
        except OSError as error:
            answer.append(error)
        done.set()
    threading.Thread(target=work, name="omega-deployments-resolve", daemon=True).start()
    if not done.wait(_left(end)):
        raise TimeoutError()
    if isinstance(answer[0], OSError):
        raise OSError("name resolution failed")
    return answer[0]

def _utf16(text): return text.encode("utf-16-be", "surrogatepass")

def _canonical(value):
    """The JavaScript canonicalJson for the text, booleans, lists and objects a create key is made of."""
    if isinstance(value, dict):
        return "{" + ",".join(f"{json.dumps(key, ensure_ascii=False)}:{_canonical(value[key])}" for key in sorted(value, key=_utf16)) + "}"
    if isinstance(value, list):
        return "[" + ",".join(_canonical(item) for item in value) + "]"
    return json.dumps(value, ensure_ascii=False)

def _text_ok(value):
    """Text that UTF-8 can carry (a lone surrogate cannot, so the request would not match the JavaScript client's)."""
    if not isinstance(value, str):
        return False
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        return False
    return True

def deployment_request(name, archive, content_sha256, *, env=None, secret_refs=(), studio=False, image=None, region=None):
    """The create request the JavaScript client sends for a prebuilt bundle (archive bytes plus the sha256 of its
    uncompressed tar, as the bundler computed it). Only that digest's shape is checked: the control plane is the authority
    on the bundle's content, and recomputing it would need the bundler's exact tar, which this client does not build.
    A region, when given, asserts where the deployment runs and is part of the Idempotency-Key."""
    env = {} if env is None else env
    if region is not None and not (isinstance(region, str) and _REGION.fullmatch(region)):
        raise _request("region must be a lowercase region name.")
    if image is not None and not (isinstance(image, str) and len(image) <= 512 and image.strip() == image and _IMAGE.fullmatch(image)):
        raise _request("image must be pinned by @sha256:<64 lowercase hex digest>.")
    if not isinstance(name, str) or not _NAME.fullmatch(name):
        raise _request("A deployment name is lowercase letters, digits and dashes, starting with a letter, at most 40 characters.")
    if not isinstance(archive, (bytes, bytearray)) or not isinstance(content_sha256, str) or not _DIGEST.fullmatch(content_sha256):
        raise _request("A bundle is its archive bytes and the 64 lowercase hex sha256 of its content.")
    if not isinstance(env, dict) or isinstance(secret_refs, (str, bytes)) or not isinstance(studio, bool):
        raise _request("env maps names to text, secret_refs is a list of names and studio is true or false.")
    refs = list(secret_refs)
    for item in [*env, *refs]:
        if not isinstance(item, str) or not _ENV_NAME.fullmatch(item):
            raise _request(f"{json.dumps(item) if _text_ok(item) else 'A name'} is not an environment variable name.")
        if item in _RESERVED or item.lower() in _PROXY_NAMES or item.startswith("OMEGA_BRIDGE_"):
            raise _request(f"{item} is set by the deployment itself; it cannot be a setting or a secret.")
    if not all(_text_ok(value) for value in env.values()):
        raise _request("Each env value is text.")
    data = bytes(archive)
    request_env = dict(env)
    if not studio:
        request_env["OMEGA_SERVE_NO_STUDIO"] = "1"
    return {"protocol": "omega-deploy/1", "name": name, **({} if region is None else {"region": region}),
            "kind": "project" if image is None else "image",
            **({} if image is None else {"image": image}),
            "bundle": {"format": "tar+gzip", "sha256": hashlib.sha256(data).hexdigest(), "contentSha256": content_sha256,
                       "size": len(data), "data": base64.b64encode(data).decode("ascii")},
            "env": request_env, "secretRefs": sorted(set(refs), key=_utf16), "serve": {"studio": studio}}

def deployment_idempotency_key(request):
    """The Idempotency-Key the JavaScript client derives: a retry of the same deploy creates nothing new."""
    entries = sorted(([key, value] for key, value in request["env"].items()), key=lambda entry: _utf16(f"{entry[0]},{entry[1]}"))
    material = [request["name"], request["bundle"]["contentSha256"], entries, request["secretRefs"], request["serve"],
                *([request["image"]] if request["kind"] == "image" else []), *([{"region": request["region"]}] if "region" in request else [])]
    return "omega-deploy-" + hashlib.sha256(_canonical(material).encode("utf-8")).hexdigest()[:40]

def _whole(value, least):
    value = int(value) if isinstance(value, float) and value.is_integer() else value
    return value if type(value) is int and least <= value <= _SAFE else None

class _Deadline(io.RawIOBase):
    """Reads the socket giving each read only what is left of the request's total time."""
    def __init__(self, sock, end): self._sock, self._end = sock, end
    def readable(self): return True
    def makefile(self, _mode): return io.BufferedReader(self)
    def readinto(self, buffer):
        self._sock.settimeout(_left(self._end))
        return self._sock.recv_into(buffer)

class DeploymentClient:
    def __init__(self, base_url, token, *, timeout=30.0, region=None):
        """region= selects that region's endpoint from OMEGA_DEPLOY_REGION_ENDPOINTS (base_url may then be None, or must be
        the same endpoint), sends it with each create and asserts it on list() and get(). No endpoint is ever taken from
        the control plane's answer."""
        # Every refusal is raised outside its handler, so no error carries the parser's exception (or the URL) as context.
        if region is not None and not (isinstance(region, str) and _REGION.fullmatch(region)):
            raise _request("region must be a lowercase region name.")
        endpoints = _region_endpoints()
        endpoint = None if region is None else endpoints.get(region)
        if region is not None and endpoint is None:
            raise _request(f"Add region {region} to {_REGIONS} with its control-plane endpoint before deploying.")
        base = _base(endpoint if base_url is None else base_url)
        if base is None:
            raise _request("The control plane URL must be https (plain http only to this machine), without credentials, query or fragment.")
        if endpoint is not None and base[:4] != (_base(endpoint) or ())[:4]:
            raise _request("base_url must match the endpoint selected by region.")
        if not isinstance(token, str) or not token.strip() or not re.fullmatch(r"[\x20-\x7e]+", token):
            raise _request("The control plane token must be printable text on one line.")
        try:
            valid = not isinstance(timeout, bool) and isinstance(timeout, (int, float)) and math.isfinite(timeout) and timeout > 0
        except OverflowError:
            valid = False
        if not valid:
            raise _request("timeout must be a positive number of seconds.")
        self._https, self._host, self._port, self._prefix, self._origin = base
        self._token, self._timeout, self._region = token, min(timeout, _MAX_TIMEOUT), region
        self._query = "" if region is None else f"?region={region}"

    def list(self):
        body = self._json("list deployments", _COLLECTION + self._query)
        items = body.get("deployments") if isinstance(body, dict) else None
        if not isinstance(items, list):
            raise _invalid("deployment list")
        return [_summary(item, "deployment list") for item in items]

    def get(self, id):
        if not isinstance(id, str) or not _ID.fullmatch(id):
            raise _request("A deployment id is 1 to 128 letters, digits, dashes or underscores.")
        detail = _detail(self._json("read the deployment", f"{_COLLECTION}/{id}{self._query}"))
        if detail["id"] != id:
            raise _invalid("deployment")
        return detail

    def create(self, name, archive, *, content_sha256, env=None, secret_refs=(), studio=False, image=None, on_access_token=None):
        """POST one deployment of a prebuilt bundle and return its first view (usually queued); poll get() until it is
        live or failed. It is never retried automatically. Repeating the same inputs normally reuses the Idempotency-Key.
        With studio=False, upgrading from a release that omitted OMEGA_SERVE_NO_STUDIO changes the key; a retry can
        create a second deployment. After a lost response, check the deployment status before retrying across that upgrade.
        The create-only accessToken goes to on_access_token(token, deployment_id) before the view is validated and is
        never part of the result."""
        request = deployment_request(name, archive, content_sha256, env=env, secret_refs=secret_refs, studio=studio, image=image,
                                     region=self._region)
        payload = json.dumps(request, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        body = self._json("create the deployment", _COLLECTION, payload, deployment_idempotency_key(request))
        token = body.get("accessToken") if isinstance(body, dict) else None
        if on_access_token is not None and isinstance(token, str) and token.strip():
            on_access_token(token, body["id"] if isinstance(body.get("id"), str) else None)
        view = _summary(body, "deployment")
        return {key: value for key, value in view.items() if key not in ("liveRevision", "revisionCount", "createdAt", "updatedAt")}

    def create_from_directory(self, name, path, *, allow_secret_files=(), **options):
        """Bundle the folder as the JavaScript bundler does (omega_client.bundle), then create(); a folder the bundler
        refuses raises its BundleError before any request. The files and folders left out are logged as a warning on the
        `omega_client.deployments` logger, which Python prints to stderr unless the program sets up logging."""
        from .bundle import bundle_project
        bundle = bundle_project(path, allow_secret_files=allow_secret_files)
        if bundle.excluded:
            shown = ", ".join(f"{json.dumps(item, ensure_ascii=False)} ({reason})" for item, reason in bundle.excluded[:20])
            more = f", and {len(bundle.excluded) - 20} more" if len(bundle.excluded) > 20 else ""
            _LOG.warning("Left out of the bundle: %s%s", shown, more)
        return self.create(name, bundle.archive, content_sha256=bundle.content_sha256, **options)

    def revisions(self, id):
        detail = self.get(id)
        return {"id": detail["id"], "name": detail["name"], "liveRevision": detail["liveRevision"], "revisions": detail["revisions"]}

    def rollback(self, id, revision, *, expect_live, reason=None, idempotency_key=None):
        """Roll back to a revision that served before, fenced on expect_live, the revision the caller saw live: the
        control plane refuses (conflict, with the live revision) when another one is live now. Never retried; pass the
        same idempotency_key to retry an earlier rollback (default: a fresh key for this call)."""
        if not isinstance(id, str) or not _ID.fullmatch(id):
            raise _request("A deployment id is 1 to 128 letters, digits, dashes or underscores.")
        target, live = _whole(revision, 1), _whole(expect_live, 1)
        for label, value in (("revision", target), ("expect_live", live)):
            if value is None:
                raise _request(f"{label} must be a whole number from 1.")
        if reason is not None and not _text_ok(reason):
            raise _request("reason is text.")
        key = f"omega-rollback-{uuid.uuid4()}" if idempotency_key is None else idempotency_key
        if not (isinstance(key, str) and len(key) <= 256 and key.strip() == key and re.fullmatch(r"[\x20-\x7e]+", key)):
            raise _request("An Idempotency-Key is 1 to 256 printable characters without spaces at either end.")
        payload = json.dumps({"expectedRevision": live, **({} if reason is None else {"reason": reason})}, ensure_ascii=False, separators=(",", ":"))
        detail = _detail(self._json("roll back", f"{_COLLECTION}/{id}/revisions/{target}/rollback", payload.encode("utf-8"), key))
        if detail["id"] != id:
            raise _invalid("deployment")
        return detail

    def delete(self, id, *, idempotency_key=None):
        """DELETE the deployment once (never retried) and return the receipt: the deployment's id and name, its deletion
        operation (deleting until the control plane is done; read the deployment again to see it finish) and what was
        removed, or None until the control plane reports it. Pass the same idempotency_key to retry an earlier delete
        (default: a fresh key for this call); only an operation carrying this call's key answers it."""
        _check_id(id)
        key = _change_key("delete", idempotency_key)
        return _delete_receipt(self._json("delete the deployment", f"{_COLLECTION}/{id}", key=key, method="DELETE"), id, key)

    def logs(self, id, *, source, revision=None, tail=None, after=None):
        """Read a deployment's log once, to its end, and return its events in order: {"kind": "line", "seq", "at",
        "line", "source", "revision"} for each line, then {"kind": "end", "reason"}. source="build" is a revision's build
        and activation log (revision=, default: the one the last change acted on, else the newest; after= starts after
        that sequence number); source="runtime" is what the serving container has printed (tail= earlier lines, default:
        the control plane's). It does not follow new output: the whole read shares the client's timeout, and a log over
        16 MiB, or a stream that closes before the control plane ends it, raises. `omega deploy logs --follow` follows."""
        _check_id(id)
        if source not in _LOG_SOURCES:
            raise _request("A log is build or runtime.")
        for label, value, least in (("revision", revision, 1), ("tail", tail, 0), ("after", after, 0)):
            if value is not None and _whole(value, least) is None:
                raise _request(f"{label} must be a whole number from {least}.")
        if source == "runtime":
            query = f"source=runtime&follow=false{'' if tail is None else f'&tail={_whole(tail, 0)}'}"
        else:
            query = "source=build" + "".join(f"&{label}={_whole(value, 0)}" for label, value in (("revision", revision), ("after", after))
                                             if value is not None)
        return self._json("read the log", f"{_COLLECTION}/{id}/logs?{query}", events=True)

    def _connect(self, end):
        """A socket to the control plane; every address tried, and the TLS handshake, share the one deadline."""
        failure = OSError()
        for family, kind, proto, _, address in _resolve(self._host, self._port, end):
            sock = socket.socket(family, kind, proto)
            try:
                sock.settimeout(_left(end))
                sock.connect(address)
                sock.settimeout(_left(end))
                return ssl.create_default_context().wrap_socket(sock, server_hostname=self._host) if self._https else sock
            except OSError as error:
                sock.close()
                failure = error
        raise failure

    def _json(self, what, path, payload=None, key=None, *, method=None, events=False):
        end, failed = time.monotonic() + self._timeout, f"The control plane at {self._origin} did not answer the request to {what}"
        connection, outcome = HTTPConnection(self._host, self._port), None
        try:
            connection.sock = self._connect(end)
            connection.sock.settimeout(_left(end))
            headers = {"authorization": "Bearer " + self._token, "accept": "text/event-stream" if events else "application/json",
                       **({} if payload is None else {"content-type": "application/json"}), **({} if key is None else {"idempotency-key": key})}
            connection.request(method or ("GET" if payload is None else "POST"), self._prefix + path, body=payload, headers=headers)
            response = HTTPResponse(_Deadline(connection.sock, end), method="GET")
            response.begin()
            status, body, refusal, retry_header = response.status, b"", b"", response.getheader("retry-after")
            if events and 200 <= status < 300:
                if not (response.getheader("content-type") or "").strip().lower().startswith("text/event-stream"):
                    outcome = _invalid("log stream")
                else:
                    log = _log_events(response)
                    outcome = log if isinstance(log, DeploymentClientError) else None
            elif 200 <= status < 300:
                body = response.read(_ANSWER_LIMIT + 1)
                if response.length or len(body) > _ANSWER_LIMIT:
                    raise IncompleteRead(b"")
            elif not 300 <= status < 400:
                try:  # a refusal body that cannot be read in time adds no facts; the refusal still stands
                    refusal = response.read(_REFUSAL_LIMIT + 1)
                except (OSError, HTTPException):
                    refusal = b""
        except IncompleteRead:
            outcome = _invalid(f"answer to the request to {what}")
        except TimeoutError:
            outcome = DeploymentClientError("timeout", f"{failed} within {math.ceil(self._timeout)} s.")
        except (OSError, HTTPException, ValueError):
            outcome = DeploymentClientError("network", f"{failed} (network error, redirect or abort).")
        finally:
            connection.close()
        if outcome is not None:
            raise outcome
        if events and 200 <= status < 300:
            return log
        if 300 <= status < 400:
            raise DeploymentClientError("network", f"{failed} (network error, redirect or abort).")
        if not 200 <= status < 300:
            server, live, retry, referral = _refusal_facts(refusal, retry_header, self._token)
            code, why = _REFUSALS.get(status) or (("server_error", ": the control plane failed to answer it.") if status >= 500 else ("refused", "."))
            why = _conflict(server, live) if status == 409 else f": too many requests; try again {'later' if retry is None else f'in {retry} s'}." if status == 429 else why
            requested, place = referral if status == 400 and referral is not None else (None, None)
            if status == 400 and referral is not None:
                region = "the requested region" if requested is None else f"region {requested}"
                why = (f": {region} is served elsewhere." if place is None else
                       f": this control plane serves another region. Set the endpoint for {region} to {place} in {_REGIONS}.")
            label = f"HTTP {status}" if server is None else f"HTTP {status}, {server}"
            raise DeploymentClientError(code, f"The control plane refused to {what} ({label}){why}", status, server_code=server,
                                        live_revision=live, retry_after_seconds=retry, requested_region=requested, endpoint=place)
        try:
            return json.loads(body.decode("utf-8-sig", "replace"), parse_constant=_no_constant)
        except (ValueError, RecursionError):
            pass
        raise _invalid(f"answer to the request to {what}")

def _check_id(id):
    if not isinstance(id, str) or not _ID.fullmatch(id):
        raise _request("A deployment id is 1 to 128 letters, digits, dashes or underscores.")

def _change_key(action, supplied):
    """A fresh key per change unless the caller passes one to retry: 1 to 256 printable characters, no spaces at either end."""
    key = f"omega-{action}-{uuid.uuid4()}" if supplied is None else supplied
    if not (isinstance(key, str) and len(key) <= 256 and key.strip() == key and re.fullmatch(r"[\x20-\x7e]+", key)):
        raise _request("An Idempotency-Key is 1 to 256 printable characters without spaces at either end.")
    return key

def _delete_receipt(body, id, key):
    target, operation = _obj(_obj(body).get("deployment")), _obj(_obj(body).get("operation"))
    name, error, error_code = target.get("name"), operation.get("error"), operation.get("errorCode")
    # Only an operation for this deployment AND this call's key answers this call.
    if (not isinstance(body, dict) or target.get("id") != id or not isinstance(name, str) or not name
            or not isinstance(operation.get("id"), str) or not operation["id"] or operation.get("kind") != "delete"
            or operation.get("idempotencyKey") != key or operation.get("status") not in _DELETION_STATUSES
            or not (error is None or isinstance(error, str)) or not (error_code is None or isinstance(error_code, str))):
        raise _invalid("delete receipt")
    removed = body.get("deleted")
    containers, images = (_whole(removed.get("containers"), 0), _whole(removed.get("images"), 0)) if isinstance(removed, dict) else (None, None)
    volume = removed.get("volume") if isinstance(removed, dict) else None
    return {"deployment": {"id": id, "name": name},
            "operation": {"id": operation["id"], "kind": "delete", "status": operation["status"], "idempotencyKey": key,
                          **{field: operation[field] for field in ("error", "errorCode") if field in operation}},
            "deleted": None if containers is None or images is None or not isinstance(volume, bool)
            else {"containers": containers, "images": images, "volume": volume}}

def _log_events(response):
    """The events of a server-sent log stream up to its end event (LF, CRLF or CR line ends, comments skipped), or the
    error that stops it. A dropped connection is stream_closed; a timeout propagates to the caller's handler. One leading BOM
    is skipped, as the SSE format requires."""
    decoder, pending, events, total, finished = codecs.getincrementaldecoder("utf-8-sig")("replace"), "", [], 0, False
    event, data, size = "", [], 0
    while not finished:
        try:
            chunk = response.read1(65_536)
        except TimeoutError:
            raise
        except (OSError, HTTPException):
            chunk = None  # a chunked stream cut off, or a reset, mid-read: the stream closed before its end event
        if chunk is None:
            break
        finished = not chunk
        text = decoder.decode(chunk, final=finished)
        total += len(text)
        if total > _LOG_LIMIT:
            return DeploymentClientError("invalid_response", "The log is longer than 16 MiB; read a build log in parts with after=, or a runtime log with a smaller tail=.")
        pending += text
        # A CR at the very end may be the first half of a CRLF: keep it until more arrives.
        hold = not finished and pending.endswith("\r")
        lines = re.split(r"\r\n|\r|\n", pending[:-1] if hold else pending)
        pending = lines.pop() + ("\r" if hold else "")
        if len(pending) > _EVENT_LIMIT:
            return _invalid("log event")
        for line in lines + ([pending] if finished and pending else []):
            if line == "":
                if data:
                    joined = "\n".join(data)
                    if event == "log":
                        line_event = _log_line(joined)
                        if line_event is None:
                            return _invalid("log event")
                        events.append(line_event)
                    elif event == "end":
                        events.append({"kind": "end", "reason": _end_reason(joined)})
                        return events
                event, data, size = "", [], 0
                continue
            if line.startswith(":"):
                continue
            field, _, value = line.partition(":")
            value = value[1:] if value.startswith(" ") else value
            if field == "event":
                event = value
            elif field == "data":
                size += len(value) + 1
                if size > _EVENT_LIMIT:
                    return _invalid("log event")
                data.append(value)
    return DeploymentClientError("stream_closed", "The log stream closed before the control plane ended it. Read it again.")

def _log_line(data):
    try:
        fields = json.loads(data, parse_constant=_no_constant)
    except (ValueError, RecursionError):
        return None
    if (not isinstance(fields, dict) or not isinstance(fields.get("line"), str) or not isinstance(fields.get("at"), str)
            or fields.get("source") not in _LOG_SOURCES):
        return None
    return {"kind": "line", "seq": _whole(fields.get("seq"), 1), "at": fields["at"], "line": fields["line"],
            "source": fields["source"], "revision": _whole(fields.get("revision"), 1)}

def _end_reason(data):
    try:
        reason = _obj(json.loads(data, parse_constant=_no_constant)).get("reason")
    except (ValueError, RecursionError):
        return ""
    return reason if isinstance(reason, str) else ""

def _summary(body, what):
    view = {field: body.get(field) for field in ("id", "name", "status")} if isinstance(body, dict) else {}
    if (not view or not all(isinstance(value, str) and value for value in view.values()) or not _ID.fullmatch(view["id"])
            or view["status"] not in _STATUSES or any(not (body.get(f) is None or isinstance(body[f], str)) for f in ("url", "studioUrl", "message"))):
        raise _invalid(what)
    revision, live = _whole(body.get("revision"), 1), body.get("liveRevision")
    if revision is None or (live is not None and _whole(live, 1) is None):
        raise _invalid(what)
    view.update(revision=revision, url=body.get("url"), studioUrl=body.get("studioUrl"), message=body.get("message"))
    # Optional display metadata stays absent when absent and null when null; only deletion can fail the deployment.
    for field, project in (("urlReach", lambda value: _pick(value, ("deployment-host", "network"))),
                           ("urlNote", _text), ("observe", _observe), ("deletion", lambda value: _deletion(value, what))):
        if field in body:
            view[field] = None if body[field] is None else project(body[field])
    return {**view, "liveRevision": _whole(live, 1), "revisionCount": _whole(body.get("revisionCount"), 0),
            "createdAt": _text(body.get("createdAt")), "updatedAt": _text(body.get("updatedAt"))}

def _observe(value):
    value, capture = _obj(value), _obj(value).get("captureContent")
    error, reason = _obj(value.get("linkError")), _obj(value.get("alertsDeferred")).get("reason")
    code, message = error.get("code"), error.get("message")
    return {"projectName": _text(value.get("projectName")), "captureContent": capture if isinstance(capture, bool) else None,
            "projectId": _text(value.get("projectId")), "link": _pick(value.get("link"), ("linked", "pending", "failing", "off")),
            "linkError": {"code": code, "message": message} if isinstance(code, str) and isinstance(message, str) else None,
            "alertsDeferred": {"reason": reason} if isinstance(reason, str) else None}

def _deletion(value, what):
    if (not isinstance(value, dict) or not isinstance(value.get("id"), str) or not value["id"] or value.get("kind") != "delete"
            or value.get("status") not in ("deleting", "failed", "completed") or not isinstance(value.get("idempotencyKey"), str)
            or not value["idempotencyKey"] or any(not (value.get(f) is None or isinstance(value[f], str)) for f in ("error", "errorCode"))):
        raise _invalid(what)
    return {field: value[field] for field in ("id", "kind", "status", "idempotencyKey", "error", "errorCode") if field in value}

def _detail(body):
    summary, listed = _summary(body, "deployment"), body.get("revisions", [])
    if not isinstance(listed, list):
        raise _invalid("deployment")
    revisions = sorted((_revision(item, summary["liveRevision"]) for item in listed), key=lambda item: -item["revision"])
    return {**summary, "revisions": revisions, "operation": _operation(body.get("operation"))}

def _revision(value, live):
    number = _whole(value.get("revision"), 1) if isinstance(value, dict) else None
    if number is None:
        raise _invalid("deployment")
    bundle = _obj(value.get("bundle"))
    return {"revision": number, "status": _pick(value.get("status"), (*_STATUSES, "superseded")), "live": number == live,
            **{field: _text(value.get(field)) for field in ("message", "changeMessage", "createdAt", "liveAt", "failedAt")},
            "bundle": {"sha256": bundle["sha256"], "files": _whole(bundle.get("files"), 0)} if isinstance(bundle.get("sha256"), str) else None}

def _operation(value):
    revision = _whole(value.get("revision"), 1) if isinstance(value, dict) else None
    if revision is None:
        return None
    return {"action": _pick(value.get("action"), ("deploy", "rollback", "token_rotation")), "revision": revision,
            "status": _pick(value.get("status"), _STATUSES), **{f: _text(value.get(f)) for f in ("message", "startedAt", "endedAt")}}

def _sent_token(token):
    """The token as a control plane reads it, and may echo it: without a space, tab, CR or LF at either end."""
    return token.strip(" \t\r\n")

def _token_label(label, token):
    """Whether a label, compared without case, holds the token as sent, or is a piece of it at least 4 characters long."""
    sent, lower = _sent_token(token).lower(), label.lower()
    return sent in lower or (len(lower) >= _FRAGMENT and lower in sent)

def _referral_endpoint(place, token):
    """The endpoint when it is safe to show: no label of the token in it as written or decoded, or in a run of letters and
    digits in either. An escape that does not decode to UTF-8 drops it, as decodeURIComponent refuses it in JavaScript."""
    if not (_endpoint_ok(place) and place.isascii() and len(place) <= 2048) or re.search(r"%(?![0-9A-Fa-f]{2})", place):
        return None
    try:
        decoded = unquote(place, errors="strict")
    except UnicodeDecodeError:
        return None
    labels = [text for raw in (place, decoded) for text in (raw, *re.findall(r"[a-z0-9]+", raw.lower()))]
    return None if any(_token_label(label, token) for label in labels) else place
