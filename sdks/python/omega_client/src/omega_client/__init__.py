"""Synchronous, dependency-free client for the Omega deployment protocol."""
from __future__ import annotations

import inspect
import io
import json
import threading
import math
import os
import re
import socket
import time
from email.utils import parsedate_to_datetime
from http.client import HTTPException
from types import SimpleNamespace
from collections.abc import Mapping
from typing import Any, Callable, Dict, Iterator, List, Optional, Sequence, Union, get_args, overload
from urllib.error import HTTPError, URLError
from urllib.parse import quote, unquote, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from . import types
from ._parts import StreamPart
from .evaluate import aevaluate, evaluate
from . import _datasets_bulk as _bulk
from ._datasets_bulk import RawBody as _RawBody
from ._feedback import _RunFeedback
from ._memory import _Memory
from .tracing import FileTraceSink, InMemoryTraceSink, set_trace_sink, trace_sink, traced, wrap_openai
from ._assistant_keywords import create_body, update_body
from . import _runs_filters
from .types import (Assistant, AssistantCatalog, AssistantDeleted, AssistantDiff, AssistantSubgraphs, AssistantVersion, CheckpointPage,
                    CheckpointState, Command, Cron, CronDeleted, CronList, Dataset, DatasetDeleted, DatasetList, DatasetRowAdded, DatasetRowsAdded,
                    DatasetRowDeleted, DatasetRowPreview, DatasetRowUpdated, EntryList, EntrySchemas, EvaluatorCreate, EvaluatorDeleted,
                    EvaluatorList, EvaluatorVersion, Experiment, ExperimentComparison, ExperimentCreate, ExperimentList, ForkPreview, ForkResult, GraphDocument, HistoryPage, ThreadHistoryState,
                    Interrupt, InterruptList, InterruptResolution, ListedReceipt, Receipt, ReceiptBreak, ReceiptList, ReceiptVerification, InterruptResolved, InterruptsResolved, JsonObject,
                    MultitaskStrategy, Namespaces, Run, RunCreateMetadata,
                    RunBreakpoints, RunDeleted, RunEvaluation, RunEvaluationList, RunEvaluationRequest, RunList, RunListItem, RunsCancelled, RunState, ServerInfo,
                    StoreDeleted, StoreItem, StoreSearchResult, Thread, ThreadChatView, ThreadDeleted, ThreadField, ThreadList, ThreadSelected, ThreadSelectedList,
                    ThreadState, RunDrift, RunMemory, RunMemoryCreate, RunMemoryCreated, RunMemoryDeleted, RunMemoryRecord, CheckpointDrift)

_MISSING = object()
_STRATEGIES = get_args(MultitaskStrategy)
_RUN_STATUSES = get_args(types.RunStatus)
# The next step a 401 names on every resource call; the TypeScript client says the same with connect(url, { token }).
# The 401 sentence is the TypeScript client's too: it names the request and the wire code before the next step.
_NEXT_STEP_401 = "Pass the bearer token this server was started with: connect(url, token=...)."
_LONE_SURROGATE = re.compile("[\ud800-\udfff]")
def _units(text): return len(text.encode("utf-16-le", "surrogatepass")) // 2  # the server counts UTF-16 units, as JavaScript does
# The characters JavaScript's String.prototype.trim removes, which is how the server decides an id is blank.
_JS_TRIMMED = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"

def _id(value):
    return quote(str(value), safe="")

_HEADER_NAME = re.compile(r"[!#$%&'*+\-.^_`|~0-9A-Za-z]+")
_HEADER_VALUE = re.compile(r"[\t\x20-\x7e]*")
# The header rule shared with the JavaScript client. The HTTP connection owns its framing headers, everywhere.
_FRAMING_HEADERS = frozenset(("host", "content-length", "transfer-encoding", "connection", "keep-alive", "te", "upgrade", "expect"))
# The client sets these per request; client headers and a typed method's headers= cannot. The generic request() can,
# except the stream cursor, and its authorization must be the client's own.
_CLIENT_HEADERS = frozenset(("authorization", "idempotency-key", "last-event-id", "accept", "content-type", "accept-encoding",
                             "origin", "cookie", "prefer"))
_HEADER_SHAPE = ("headers maps header names to strings of printable ASCII or tabs, or None to leave one out, each name once in "
                 "any case.")

def _owned_header(name, generic):
    """Why the client refuses this lower-case header name, or None when it may be sent."""
    if name in _FRAMING_HEADERS or name.startswith("proxy-"):
        return f"The {name} header belongs to the HTTP connection; it cannot be set."
    if name == "last-event-id":
        return "The last-event-id header is the stream's resume cursor: pass last_event_id to the stream methods."
    if generic or name not in _CLIENT_HEADERS:
        return None
    if name == "authorization":
        return ("The authorization header carries the client's bearer token: pass the token as api_key (get_client, "
                "get_sync_client) or as token (connect), not in headers.")
    if name == "idempotency-key":
        return "The idempotency-key header is set per call: pass idempotency_key to the methods that take one."
    return f"The {name} header is set by the client for each request; it cannot be set in headers."

_SHOWN_NAME_UNITS = 64

def _shown_name(name):
    """An invalid header name as a refusal shows it: lower-cased, as every other refusal names a header, and cut."""
    lower = name.lower()
    return lower if len(lower) <= _SHOWN_NAME_UNITS else lower[:_SHOWN_NAME_UNITS] + "..."

def _checked_headers(headers, generic=False):
    """Extra request headers as a new dict of lower-case names to trimmed values (None leaves one out), or the refusal
    text when they cannot be sent. Values are not repeated in the text."""
    if headers is None:
        return {}
    if not isinstance(headers, Mapping):
        return _HEADER_SHAPE
    checked, seen = {}, set()
    for name, value in headers.items():
        if not isinstance(name, str) or not _HEADER_NAME.fullmatch(name):
            shown = json.dumps(_shown_name(name)) if isinstance(name, str) else "A header name that is not a string"
            return f"{shown} is not a header name. {_HEADER_SHAPE}"
        lower = name.lower()
        if lower in seen:
            return f"The {lower} header is given more than once. {_HEADER_SHAPE}"
        seen.add(lower)
        refusal = _owned_header(lower, generic)
        if refusal is not None:
            return refusal
        if value is None:
            continue
        if not isinstance(value, str) or not _HEADER_VALUE.fullmatch(value):
            return f"The value of the {lower} header is not a string of printable ASCII or tabs. {_HEADER_SHAPE}"
        value = value.strip(" \t")
        if value == "":
            return f"The {lower} header is empty once spaces and tabs are trimmed; give a value, or None to leave it out."
        checked[lower] = value
    return checked

def _query(values):
    encoded = urlencode({k: json.dumps(v, separators=(",", ":")) if isinstance(v, (dict, list, bool)) else v for k, v in values.items() if v is not None}, safe=",")
    return "?" + encoded if encoded else ""

class RemoteAgentError(Exception):
    """A request that did not succeed. A `callback_failed` error from a run start (an `on_run_created` that raised) also
    has `run_id` and `thread_id` (None for a stateless run) of the run that started and goes on, and the callback's own
    error as `__cause__`; both are None on every other error.

    An error raised for an attempted dataset upload batch also has `batch`, `first_row` (both zero-based), `row_count`,
    `refused`, `outcome`, and `idempotency_key` (the upload ID, with client token spellings masked).
    """
    def __init__(self, status, code, message, details=None, *, transport_failure=False, run_id=None, thread_id=None):
        super().__init__(message)
        self.status, self.code, self.details, self._transport_failure = status, code, details, transport_failure
        self.run_id, self.thread_id = run_id, thread_id
        self.retry_after = None
        self.response = None

    @property
    def status_code(self):
        """The HTTP status of a refusal the server sent, else None (langgraph-sdk's name for `status`)."""
        return self.status


class _ErrorResponse:
    """What `error.response` holds for a refusal: the status, the (masked, truncated) body text and a json() reader.
    It is not an httpx.Response; the client uses urllib."""
    def __init__(self, status_code, text, body, dataset_issue=None, retry_after=None):
        self.status_code, self.text, self._body = status_code, text, body
        self.retry_after = retry_after
        self._dataset_issue = dataset_issue

    def _mask_body(self, mask):
        try:
            self._body = mask(self._body)
        except RecursionError:
            self._body = None

    def json(self):
        if self._body is None:
            raise ValueError("The response body is not JSON.")
        return self._body


class APIStatusError(RemoteAgentError):
    """A refusal with an HTTP status of 400 or more, as langgraph_sdk's APIStatusError. It is a RemoteAgentError, not an
    httpx.HTTPStatusError: catch it by class, `error.status_code` or `error.response.status_code`."""

class BadRequestError(APIStatusError): pass
class AuthenticationError(APIStatusError): pass
class PermissionDeniedError(APIStatusError): pass
class NotFoundError(APIStatusError): pass
class ConflictError(APIStatusError): pass
class UnprocessableEntityError(APIStatusError): pass
class RateLimitError(APIStatusError): pass
class InternalServerError(APIStatusError): pass

_STATUS_CLASSES = {400: BadRequestError, 401: AuthenticationError, 403: PermissionDeniedError, 404: NotFoundError,
                   409: ConflictError, 422: UnprocessableEntityError, 429: RateLimitError}
_BODY_TEXT_LIMIT = 1000
_MAX_RETRY_AFTER_SECONDS = 60.0


def _retry_after_seconds(value):
    """Parse Retry-After's delta-seconds or HTTP-date form into a bounded delay."""
    if not isinstance(value, str):
        return None
    try:
        seconds = float(value.strip())
        if math.isfinite(seconds) and seconds >= 0:
            return min(seconds, _MAX_RETRY_AFTER_SECONDS)
    except ValueError:
        pass
    try:
        seconds = parsedate_to_datetime(value).timestamp() - time.time()
    except (TypeError, ValueError, OverflowError, IndexError):
        return None
    return min(max(0.0, seconds), _MAX_RETRY_AFTER_SECONDS) if math.isfinite(seconds) else None

def _status_class(status):
    if not isinstance(status, int) or isinstance(status, bool) or status < 400:
        return RemoteAgentError
    return _STATUS_CLASSES.get(status, InternalServerError if status >= 500 else APIStatusError)

class RemoteDefaultSetError(RemoteAgentError):
    """The default preset of an entry is set, and the read of the catalog that followed failed. `result` is
    {"entryId", "presetId", "version"}, the default now in effect; `status`, `code` and `message` are those of the failed
    read, which is `__cause__`. Nothing is retried. The client has no cancellation: a timeout is a failed read, and a
    KeyboardInterrupt during the read reaches the caller as it is."""
    def __init__(self, result, cause=None, read_status=None):
        read = cause if isinstance(cause, RemoteAgentError) else None
        super().__init__(read.status if read else read_status, "default_set_read_failed",
                         "The default preset is set, and the read of the catalog that followed " + ("failed" if cause is not None else "did not list it") + (": " + str(read) if read else ""),
                         read.details if read else None)
        self.result = result

def _drain(response):
    try:
        response.read()
    except Exception:
        pass
    finally:
        response.close()

def _timeout_shape(timeout):
    """(read timeout, connect timeout) of a timeout given as langgraph-sdk takes it: None (no read limit), a number of
    seconds, an object with httpx.Timeout's connect and read attributes, or a (connect, read, write, pool) 4-tuple.
    Only connect and read are used here (a request is one urllib call): write and pool are checked and ignored."""
    def number(value, name):
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0:
            raise RemoteAgentError(None, "invalid_request", f"timeout {name} must be a finite positive number of seconds, or None.")
        return value
    if timeout is None:
        return None, None
    if isinstance(timeout, tuple):
        if len(timeout) != 4:
            raise RemoteAgentError(None, "invalid_request", "A timeout tuple is (connect, read, write, pool): four values, each a number or None.")
        connect, read = timeout[0], timeout[1]
        for name, value in zip(("connect", "read", "write", "pool"), timeout):
            if value is not None:
                number(value, name)
        return read, connect
    if not isinstance(timeout, (int, float)) and hasattr(timeout, "connect") and hasattr(timeout, "read"):
        connect, read = getattr(timeout, "connect"), getattr(timeout, "read")
        return (None if read is None else number(read, "read")), (None if connect is None else number(connect, "connect"))
    if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or not math.isfinite(timeout) or timeout <= 0:
        raise RemoteAgentError(None, "invalid_request", "timeout must be a finite positive number of seconds, None, "
                               "a (connect, read, write, pool) tuple or an httpx.Timeout.")
    return timeout, None

class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        return None

class Client:
    url: str
    timeout: Optional[float]
    connect_timeout: Optional[float]
    threads: _Threads
    runs: _Runs
    assistants: _Assistants
    evaluators: _Evaluators
    experiments: _Experiments
    datasets: _Datasets
    prompts: "_Prompts"
    interrupts: _Interrupts
    store: _Store
    crons: _Crons
    receipts: _Receipts
    http: "_Http"

    def __init__(self, url, token, *, timeout=45, headers=None, connect_timeout=None):
        try:
            parsed = urlsplit(url)
            if not isinstance(url, str) or parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username is not None or parsed.password is not None or parsed.query or parsed.fragment or "\\" in url or any(ord(c) < 32 for c in url):
                raise ValueError()
            parsed.port
        except (ValueError, TypeError, AttributeError):
            raise RemoteAgentError(None, "invalid_url", "Use an HTTP(S) server base URL without credentials, query or fragment.") from None
        if isinstance(token, str) and re.fullmatch(r"sha256:[0-9a-f]{64}", token, re.I):
            # The server keeps the digest to check tokens against; the server refuses a digest sent as the token.
            raise RemoteAgentError(None, "invalid_token", "This value is the token's sha256 digest, which the agent server keeps to check tokens against, "
                                   "not the bearer token. Pass the bearer token itself, not its sha256 digest: the contents of the token file that omega serve token wrote or omega deploy printed.")
        if not isinstance(token, str) or not re.fullmatch(r"[\x21-\x7e]+", token):
            raise RemoteAgentError(None, "invalid_token", "Supply the bearer token without spaces or control characters.")
        timeout, shaped_connect = _timeout_shape(timeout)
        if connect_timeout is None:
            connect_timeout = shaped_connect
        if connect_timeout is not None and (isinstance(connect_timeout, bool) or not isinstance(connect_timeout, (int, float)) or not math.isfinite(connect_timeout) or connect_timeout <= 0):
            raise RemoteAgentError(None, "invalid_request", "connect_timeout must be a finite positive number of seconds, or left out.")
        extra = _checked_headers(headers)
        if isinstance(extra, str):
            raise RemoteAgentError(None, "invalid_request", extra)
        self.url, self.timeout, self._token, self._headers = parsed.geturl().rstrip("/"), timeout, token, extra
        self.connect_timeout = connect_timeout
        self._base = self.url
        self._spellings = sorted({token, quote(token, safe=""), json.dumps(token)[1:-1]}, key=len, reverse=True)
        self._opener = build_opener(ProxyHandler({}), _NoRedirect())
        self.threads, self.runs = _Threads(self), _Runs(self)
        self.traces = _Traces(self)
        self.threads.chat = _ThreadChat(self)
        self.assistants, self.interrupts = _Assistants(self), _Interrupts(self)
        self.store, self.crons = _Store(self), _Crons(self)
        self.evaluators = _Evaluators(self)
        self.experiments = _Experiments(self)
        self.datasets = _Datasets(self)
        self.prompts = _Prompts(self)
        self.memory = _Memory(self)
        self.receipts = _Receipts(self)
        self.http = _Http(self)
        self._fleet: Optional["FleetClient"] = None

    @property
    def fleet(self) -> "FleetClient":
        """Ubiquitous Omega Fleet client bound to this client's URL, bearer token, timeout, and headers."""
        if self._fleet is None:
            self._fleet = FleetClient(
                url=self.url,
                api_key=self._token,
                timeout=self.timeout if self.timeout is not None else 45.0,
                headers=self._headers,
            )
        return self._fleet

    def close(self) -> None:
        """Each request opens and closes its own connection, so there is nothing to release: calling it again is fine,
        and requests after it still work."""

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        self.close()

    def _mask(self, value):
        if isinstance(value, str):
            for spelling in self._spellings:
                value = re.sub(re.sub(r"%[0-9a-fA-F]{2}", r"(?i:\g<0>)", re.escape(spelling)), "[redacted]", value)
        elif isinstance(value, dict):
            value = {self._mask(k): self._mask(v) for k, v in value.items()}
        elif isinstance(value, list):
            value = [self._mask(v) for v in value]
        return value

    def _error(self, status, code, message, details=None):
        return _status_class(status)(status, self._mask(code), self._mask(message), self._mask(details), transport_failure=status is None and code == "network_error")

    def _open(self, method, path, body=_MISSING, headers=None, timeout=None, wait=False, early=False):
        if not isinstance(path, str) or not path.startswith("/") or path.startswith("//") or "\\" in path or any(c in path for c in "\r\n"):
            raise self._error(None, "invalid_request", "Use a path on the server beginning with a single /.")
        raw = body if isinstance(body, _RawBody) else None
        fields = {**self._headers, "accept": "application/json", **({"content-type": raw.content_type if raw else "application/json"} if body is not _MISSING else {}),
                  **{k.lower(): v for k, v in (headers or {}).items()}, "authorization": "Bearer " + self._token}
        data = None if body is _MISSING else raw.data if raw else json.dumps(body, ensure_ascii=False, allow_nan=False).encode()
        request = Request(self._base + path, data=data, headers=fields, method=method)
        try:
            # A request that waits for a run to settle (runs.wait, runs.join) has no read time limit, as in LangGraph.
            # One that asked for an early head (a join, a waiting start) is bounded by connect_timeout until its response
            # headers arrive, only when the caller set connect_timeout: a server that ignores `Prefer: respond-early`
            # sends no head until the run ends, and a bound the caller did not ask for would cut every long wait.
            bounded = wait and early and self.connect_timeout is not None
            response = self._opener.open(request, timeout=self.connect_timeout if bounded else None if wait else self.timeout if timeout is None else timeout)
            if bounded:
                try:
                    response.fp.raw._sock.settimeout(None)
                except AttributeError:
                    # urllib has no public way to lift the read limit once the headers are in. Without the socket the
                    # body read would stop at connect_timeout, so refuse the join here rather than cut it off later.
                    response.close()
                    raise self._error(None, "unsupported_runtime", "This Python's HTTP client does not expose the response "
                                      "socket, so a join cannot wait past connect_timeout for the run to settle. Use runs.wait, "
                                      "or raise connect_timeout above the run's longest duration.") from None
            return response
        except HTTPError as response:
            with response:
                if 300 <= response.code < 400:
                    raise self._error(response.code, "redirect_refused", "The server redirected the request; redirects are not followed.") from None
                raw, value = b"", {}
                retry_after = response.headers.get("Retry-After")
                try:
                    raw = response.read(_BODY_TEXT_LIMIT * 8)
                    if raw:
                        value = json.loads(raw)
                except (ValueError, UnicodeError, OSError, HTTPException, RecursionError):
                    value = {}
            raise self._refusal(response.code, value, raw, method, path, retry_after=retry_after) from None
        except (OSError, URLError, HTTPException):
            raise self._error(None, "network_error", "The request failed; its dispatch state may be unknown.") from None

    def _refusal(self, status, value, raw=b"", method=None, path=None, retry_after=None):
        """The error for a refusal with this status and error document (`{"error": {"code", "message", "details"}}`).

        A body that is not the Omega envelope still speaks: a string `error`, `message` or `detail` of a JSON body, or
        the text of a non-JSON body (a proxy's page), masked and cut to 1000 characters, is the message; the same text
        is `error.response.text`.

        A 401 says what the TypeScript client says: the request that was refused (`method` and `path`), the wire code and
        the next step. The server's own words stay in `error.response.text`."""
        error = value.get("error", {}) if isinstance(value, dict) else {}
        shown = error if isinstance(error, dict) else {}
        code, message = shown.get("code"), shown.get("message")
        # Keep the known wire classification apart from diagnostics, which may be masked or omitted.
        dataset_issue = None
        if (status == 409 and code in ("invalid_dataset", "idempotency_in_flight")
                or status == 422 and code == "idempotency_conflict" and message != "Please reconcile the earlier request"):
            dataset_issue = code
        code = code if isinstance(code, str) and code else ("unauthorized" if status == 401 else f"http_{status}")
        if not isinstance(message, str):
            text = None
            if isinstance(value, dict):
                text = next((value[key] for key in ("message", "detail", "error") if isinstance(value.get(key), str) and value[key].strip()), None)
            if text is None and not value and raw and raw.strip() not in (b"{}", b"[]", b"null"):
                text = raw.decode("utf-8", "replace").strip()
            message = "The server refused the request." if not text else str(self._mask(text))[:_BODY_TEXT_LIMIT]
        if status == 401:
            # Every resource's 401 names the request and the next step, as the TypeScript client's does.
            request = f" for {method} {path}" if method and path else ""
            message = f"The agent server refused the token{request} (401 {code}). {_NEXT_STEP_401}"
        try:
            failure = self._error(status, code, message, shown.get("details"))
        except RecursionError:
            # The decoder can accept objects deeper than the redactor can traverse. Omit those details.
            failure = self._error(status, code, message)
            value = {"error": {"code": failure.code, "message": str(failure)}}
        body = raw.decode("utf-8", "replace") if isinstance(raw, bytes) else ""
        failure.retry_after = _retry_after_seconds(retry_after) if status == 429 else None
        failure.response = _ErrorResponse(status, str(self._mask(body))[:_BODY_TEXT_LIMIT * 4],
                                          value if isinstance(value, (dict, list)) else None, dataset_issue, failure.retry_after)
        return failure

    def request(self, method, path, body=_MISSING, headers=None) -> Any:
        """One request to the server. headers may set any header but the HTTP connection's own and last-event-id;
        an authorization header must be this client's bearer token. None leaves a header out; values are trimmed."""
        checked = self._request_headers(headers)
        if body is _MISSING and "content-type" in checked:
            raise self._error(None, "invalid_request", "A content-type header goes with a body; this request has none.")
        return self._exchange(method, path, body, checked)[0]

    def _request_headers(self, headers):
        checked = _checked_headers(headers, generic=True)
        if isinstance(checked, str):
            raise self._error(None, "invalid_request", checked)
        if "authorization" in checked and checked.pop("authorization") != "Bearer " + self._token:
            raise self._error(None, "invalid_request", "The authorization header differs from this client's bearer token; "
                              "connect with that token instead.")
        return checked

    def _waiting(self, method, path, body=_MISSING, headers=None, *, early=False, on_head=None):
        """A request that waits for a run to settle, without the client's timeout. `early`: it asks the server for its
        head at once (`Prefer: respond-early`; a join, a waiting start), so connecting and the headers are bounded by
        connect_timeout when the caller set one."""
        return self._exchange(method, path, body, self._request_headers(headers), wait=True, early=early, on_head=on_head)[0]

    def _exchange(self, method, path, body=_MISSING, headers=None, *, wait=False, early=False, on_head=None, check_response=None):
        """One request: the answer's JSON and its response headers (names lower-cased).

        on_head(headers) sees the headers before the body is read. What it raises ends the request at once; the body is
        then read and dropped in the background, not cut off, because a cut connection can stop a run that goes on.
        check_response(value, status, headers) can validate the decoded answer with its status and headers."""
        if early:
            headers = _with_respond_early(headers)
        response, status = None, None
        try:
            response = self._open(method, path, body, headers, wait=wait, early=early)
            answered = {name.lower(): value for name, value in response.headers.items()}
            if on_head is not None:
                try:
                    on_head(answered)
                except BaseException:
                    threading.Thread(target=_drain, args=(response,), daemon=True).start()
                    response = None
                    raise
            if _asks_early(headers):
                # A waiting start's run can take longer than the socket timeout: the head has arrived, so the read of the
                # body that follows waits as long as the run does (the JavaScript waiting start has no timeout either).
                _untimed(response)
            status = response.status
            payload = response.read()
        except (OSError, HTTPException):
            raise self._error(status if check_response is not None else None, "network_error",
                              "The response could not be read; the request is not retried.") from None
        finally:
            if response is not None:
                response.close()
        try:
            value = json.loads(payload) if payload else None
        except (ValueError, UnicodeError):
            raise self._error(status, "invalid_response", "The server returned a body that is not JSON.") from None
        except RecursionError:
            raise self._error(status, "invalid_response", "The response exceeds this runtime's JSON decoding depth.") from None
        if status == 200 and not payload and _asks_early(headers):
            raise self._error(200, "invalid_response", "The server answered 200 and then ended the body with no data.")
        # A start that asked for an early head got its 200 before the run stopped: a run it could not answer is the error
        # document {"status": ..., "error": {...}} in place of the run, raised as the refusal it stands for.
        if status == 200 and _asks_early(headers) and isinstance(value, dict) and isinstance(value.get("error"), dict):
            raise self._refusal(_early_failure_status(value.get("status")), value, b"", method, path)
        if check_response is not None:
            check_response(value, status, answered)
        return value, answered

    def info(self) -> ServerInfo: return self.request("GET", "/studio/v1/info")
    def entries(self) -> EntryList: return self.request("GET", "/studio/v1/entries")
    def graph(self, entry_id, *, xray=0) -> GraphDocument:
        """The entry's declared graph, with nested graphs opened xray levels deep."""
        return self.request("GET", f"/studio/v1/entries/{_id(entry_id)}/graph" + (_query({"xray": xray}) if xray > 0 else ""))
    def schemas(self, entry_id) -> EntrySchemas:
        """The entry's declared input, output, state and tool schemas; null where nothing was declared."""
        return self.request("GET", f"/studio/v1/entries/{_id(entry_id)}/schemas")

class _Http:
    """langgraph-sdk's `client.http`: get, post, put, patch and delete to any path on the server, each through `request()`
    (the bearer token, the header rule and the error classes apply). `params` is added to the query; `json` is the body.
    The answer is the JSON the server sent. `on_response` (a hook on the httpx response) has no counterpart: it is refused."""
    def __init__(self, client): self._c = client

    def _send(self, method, path, json=_MISSING, params=None, headers=None, on_response=None):
        if on_response is not None:
            raise self._c._error(None, "invalid_request", "on_response is not supported: this client has no httpx response to hand "
                                 "to a hook. Read the answer http returns, or catch the error it raises.")
        if params is not None and (not isinstance(params, dict) or not isinstance(path, str)):
            raise self._c._error(None, "invalid_request", "params is a dict, and path a string.")
        if params and isinstance(path, str):
            joined = _query(params)
            path = path + ("&" + joined[1:] if "?" in path else joined)
        return self._c.request(method, path, json, headers)

    def get(self, path, *, params=None, headers=None, on_response=None): return self._send("GET", path, params=params, headers=headers, on_response=on_response)
    def post(self, path, *, json=_MISSING, params=None, headers=None, on_response=None): return self._send("POST", path, json, params, headers, on_response)
    def put(self, path, *, json=_MISSING, params=None, headers=None, on_response=None): return self._send("PUT", path, json, params, headers, on_response)
    def patch(self, path, *, json=_MISSING, params=None, headers=None, on_response=None): return self._send("PATCH", path, json, params, headers, on_response)
    def delete(self, path, *, json=_MISSING, params=None, headers=None, on_response=None): return self._send("DELETE", path, json, params, headers, on_response)

class _Evaluators:
    """Named, versioned evaluators; return server JSON unchanged and do not retry."""
    def __init__(self, client): self._c = client

    def _name(self, name):
        if not isinstance(name, str) or name == "":
            raise self._c._error(None, "invalid_request", "An evaluator name is a non-empty string.")
        return name

    def _path(self, name):
        return "/studio/v1/evaluators/" + _id(self._name(name))

    def list(self, **query) -> EvaluatorList:
        """Latest versions in name order; only limit and offset are sent, with defaults left to the server."""
        return self._c.request("GET", "/studio/v1/evaluators" + _query({key: query[key] for key in ("limit", "offset") if key in query}))

    def get(self, name: str) -> EvaluatorVersion:
        return self._c.request("GET", self._path(name))

    def get_version(self, name: str, version: int) -> EvaluatorVersion:
        path = self._path(name)
        if type(version) is not int or not 1 <= version <= 9007199254740991:
            raise self._c._error(None, "invalid_request", "An evaluator version is a positive safe integer.")
        return self._c.request("GET", path + "/versions/" + _id(version))

    def create(self, body: EvaluatorCreate) -> EvaluatorVersion:
        """Create a name or a new version if judge or description changes; unchanged input returns the latest version."""
        if not isinstance(body, dict):
            raise self._c._error(None, "invalid_request", "An evaluator create body is a JSON object.")
        self._name(body["name"] if "name" in body else None)
        return self._c.request("POST", "/studio/v1/evaluators", body)

    def delete(self, name: str) -> EvaluatorDeleted:
        """Delete the named evaluator and every version of its definition."""
        return self._c.request("DELETE", self._path(name))


class _Datasets:
    """Local datasets (JSON Lines files beside the dev store); the client does not retry requests."""
    def __init__(self, client): self._c = client

    def _segment(self, value, what):
        if not isinstance(value, str) or value.strip(_JS_TRIMMED) == "" or _LONE_SURROGATE.search(value):
            raise self._c._error(None, "invalid_request", f"{what} is a nonblank, well-formed string.")
        if value in (".", ".."):
            raise self._c._error(None, "invalid_request", f"{what} cannot be a dot segment.")
        return _id(value)

    def _path(self, name): return "/studio/v1/datasets/" + self._segment(name, "A dataset name")

    def _object(self, value, allowed, what):
        if not isinstance(value, dict) or type(value) is not dict:
            raise self._c._error(None, "invalid_request", f"{what} is a JSON object.")
        extra = next((key for key in value if key not in allowed), None)
        if extra is not None:
            raise self._c._error(None, "invalid_request", f"{what} has no field {extra}.")
        return value

    def _row(self, body):
        value = self._object(body, ("step", "edited", "input", "output"), "A dataset row")
        if "step" in value:
            if "input" in value or "output" in value:
                raise self._c._error(None, "invalid_request", "A dataset row names a step or gives an input, not both.")
            step = self._object(value["step"], ("runId", "nodeId", "superstep"), "step")
            for key in ("runId", "nodeId"):
                if not isinstance(step.get(key), str) or step[key] == "":
                    raise self._c._error(None, "invalid_request", f"step.{key} is a non-empty string.")
            if "superstep" in step and (type(step["superstep"]) is not int or not 0 <= step["superstep"] <= 9007199254740991):
                raise self._c._error(None, "invalid_request", "step.superstep is a whole number of at least 0.")
            if "edited" in value:
                edited = self._object(value["edited"], ("input", "output"), "edited")
                if "input" not in edited:
                    raise self._c._error(None, "invalid_request", "edited gives the row's input (edited.input).")
            return value
        if "edited" in value:
            raise self._c._error(None, "invalid_request", "edited goes with a step.")
        if "input" not in value:
            raise self._c._error(None, "invalid_request", "A dataset row names a step (step) or gives its input (input).")
        return value

    def list(self) -> DatasetList:
        return self._c.request("GET", "/studio/v1/datasets")

    def get(self, name: str, *, rows=None) -> Dataset:
        """One dataset with its rows. rows ({"split", "input", "output"}) keeps the rows of those splits whose input and
        output contain the given values; it is applied here, on the whole dataset the server sent."""
        path = self._path(name)
        if rows is None:
            return self._c.request("GET", path)
        wanted = _bulk.check_filter(rows, self._fail)
        return _bulk.filter_dataset(self._c.request("GET", path), wanted)

    def add_rows(self, name: str, rows, *, batch_size=_bulk.DEFAULT_BATCH_SIZE,
                 idempotency_key: Optional[str] = None) -> DatasetRowsAdded:
        """Add many rows ({"input", "output", "split"}) in batches of batch_size (1 to 1000). Every row is checked first.

        idempotency_key is an upload identifier (1 to 200 visible ASCII characters without spaces). None generates a new
        identifier for this call. To replay an upload, save the identifier before calling and use it with the original
        ordered rows, batch size, dataset, client version, server, store, principal, authorization filter and stamp
        within 24 hours. The client does not retry. A first-batch error is raised; a later error returns a plain record
        in errors. `replayed` counts acknowledged batches served from an earlier submission. A 409 counts as a refusal
        only for invalid_dataset. A refusal is for this attempt only. An unsubmitted batch has no conflict record.
        """
        path = self._path(name)

        def send(body, key, row_count):
            def check_response(value, status, headers):
                if status != 201 or not _bulk.is_acknowledgement(value, name, row_count, headers.get("location") == path):
                    raise self._c._error(status, "invalid_response", "The response did not acknowledge the batch.")

            value, headers = self._c._exchange("POST", path + "/rows:bulk", body, _key(key), check_response=check_response)
            marker = value.get("replayed")
            return value["rows"], marker if isinstance(marker, bool) else headers.get("idempotent-replayed") == "true"

        return _bulk.add_rows(name, rows, batch_size, idempotency_key, send, self._fail, self._c._mask, RemoteAgentError)

    def _fail(self, message): return self._c._error(None, "invalid_request", message)

    def delete(self, name: str) -> DatasetDeleted:
        """Delete the dataset's file; experiments and runs made from it keep what they recorded."""
        return self._c.request("DELETE", self._path(name))

    def add_row(self, name: str, body) -> DatasetRowAdded:
        """Add a row from a step of a run (optionally edited) or from an input and output; a new name makes the dataset."""
        path = self._path(name)
        return self._c.request("POST", path + "/rows", self._row(body))

    def update_row(self, name: str, row_id: str, body) -> DatasetRowUpdated:
        """Replace a row's input, output or both in place; the last write wins."""
        path = self._path(name) + "/rows/" + self._segment(row_id, "A row id")
        value = self._object(body, ("input", "output"), "A row update")
        if "input" not in value and "output" not in value:
            raise self._c._error(None, "invalid_request", "A row update gives the row's input, its output, or both.")
        return self._c.request("PATCH", path, value)

    def delete_row(self, name: str, row_id: str) -> DatasetRowDeleted:
        path = self._path(name) + "/rows/" + self._segment(row_id, "A row id")
        return self._c.request("DELETE", path)


class _Experiments:
    """Experiments, a dataset run through an entry and scored; return server JSON unchanged and do not retry."""
    def __init__(self, client): self._c = client

    def _arg(self, value, what):
        if not isinstance(value, str) or value == "":
            raise self._c._error(None, "invalid_request", f"{what} is a non-empty string.")
        return value

    def start(self, body: ExperimentCreate, *, idempotency_key=None) -> Experiment:
        """Start an experiment; the server answers 202 with it as it begins. Read it again with get until its status is not running.

        idempotency_key (a nonblank string) is sent as the Idempotency-Key header: a retry with the same key and body
        answers the first experiment instead of starting another.
        """
        if not isinstance(body, dict):
            raise self._c._error(None, "invalid_request", "An experiment start body is a JSON object.")
        payload = dict.copy(body)
        self._arg(payload.get("dataset"), "dataset")
        self._arg(payload.get("entry"), "entry")
        if idempotency_key is not None and (not isinstance(idempotency_key, str) or not idempotency_key.strip()):
            raise self._c._error(None, "invalid_request", "idempotency_key must be a nonblank string.")
        return self._c.request("POST", "/studio/v1/experiments", payload, _key(idempotency_key))

    def list(self, *, dataset=None, entry=None) -> ExperimentList:
        """Experiments, newest first, optionally of one dataset or entry; a filter left out or None is not sent."""
        query = {"dataset": dataset, "entry": entry}
        values = {key: self._arg(query[key], key) for key in ("dataset", "entry") if query[key] is not None}
        return self._c.request("GET", "/studio/v1/experiments" + _query(values))

    def get(self, experiment_id: str) -> Experiment:
        """One experiment with every row's result."""
        return self._c.request("GET", "/studio/v1/experiments/" + _id(self._arg(experiment_id, "An experiment id")))

    def compare(self, experiment_id: str, baseline_id: str) -> ExperimentComparison:
        """Compare an experiment with a baseline experiment of the same entry and dataset."""
        path = "/studio/v1/experiments/" + _id(self._arg(experiment_id, "An experiment id")) + "/compare"
        return self._c.request("GET", path + _query({"baseline": self._arg(baseline_id, "baseline_id")}))

    def wait(self, experiment_id: str, *, timeout: float = 600.0, interval: float = 0.5, max_interval: Optional[float] = None) -> Experiment:
        """Read the experiment and return it once its status is not running.

        interval is the wait in seconds before the second read; each wait after it is half as long again, up to
        max_interval (5 seconds, or interval when that is longer). After timeout seconds it raises a RemoteAgentError
        with code wait_timeout; a refused read raises its own typed error and ends the wait. On the async client the wait
        runs in a worker thread and cannot be cancelled: it ends at the experiment's end or at timeout.
        """
        path = "/studio/v1/experiments/" + _id(self._arg(experiment_id, "An experiment id"))
        def seconds(value, what):
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0:
                raise self._c._error(None, "invalid_request", f"{what} is a positive number of seconds.")
            return float(value)
        limit, pause = seconds(timeout, "timeout"), seconds(interval, "interval")
        ceiling = seconds(max_interval, "max_interval") if max_interval is not None else max(pause, 5.0)
        if ceiling < pause:
            raise self._c._error(None, "invalid_request", "max_interval is at least interval.")
        deadline = time.monotonic() + limit
        while True:
            answer = self._c.request("GET", path)
            if answer.get("status") != "running":
                return answer
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise self._c._error(None, "wait_timeout", f"Experiment {experiment_id} was still running after {limit:g} seconds "
                                     f"({answer.get('done')} of {answer.get('total')} rows done). Call experiments.wait again, or raise timeout.")
            time.sleep(min(pause, remaining))
            pause = min(pause * 1.5, ceiling)


def _holds_metadata(version, wanted):
    """True when the version's own config.metadata has every key of wanted with an equal JSON value."""
    config = version.get("config")
    have = config.get("metadata") if isinstance(config, dict) else None
    have = have if isinstance(have, dict) else {}
    return all(key in have and _json_equal(have[key], value) for key, value in wanted.items())

def _json_equal(left, right):
    """Equal as JSON: true is not 1, arrays compare in order, objects by key in any order."""
    if isinstance(left, bool) or isinstance(right, bool):
        return type(left) is type(right) and left == right
    if isinstance(left, dict) and isinstance(right, dict):
        return left.keys() == right.keys() and all(_json_equal(left[k], right[k]) for k in left)
    if isinstance(left, list) and isinstance(right, list):
        return len(left) == len(right) and all(_json_equal(x, y) for x, y in zip(left, right))
    if isinstance(left, (dict, list)) or isinstance(right, (dict, list)):
        return False
    return left == right


class _Assistants:
    def __init__(self, client): self._c = client
    def list(self, entry_id) -> AssistantCatalog: return self._c.request("GET", f"/studio/v1/entries/{_id(entry_id)}/presets")
    def get(self, assistant_id) -> Assistant: return self._c.request("GET", f"/studio/v1/presets/{_id(assistant_id)}")
    def _entry_id(self, assistant_id):
        if not isinstance(assistant_id, str) or assistant_id == "":
            raise self._c._error(None, "invalid_request", "assistant_id is a non-empty string.")
        assistant = self.get(assistant_id)
        entry_id = assistant["entryId"] if isinstance(assistant, dict) and "entryId" in assistant else None
        if not isinstance(entry_id, str) or entry_id == "":
            raise self._c._error(None, "invalid_response", "The server returned an assistant without a non-empty string entryId.")
        return entry_id
    def get_graph(self, assistant_id: str, xray=0) -> GraphDocument:
        """Read the assistant then its entry's graph unchanged, with graph's xray handling; never retry."""
        return self._c.graph(self._entry_id(assistant_id), xray=xray)
    def get_schemas(self, assistant_id: str) -> EntrySchemas:
        """Read the assistant then its entry's schemas unchanged; a refusal stops the call without retries."""
        return self._c.schemas(self._entry_id(assistant_id))
    def get_subgraphs(self, assistant_id: str, *, namespace: Optional[str] = None, recurse: bool = False) -> AssistantSubgraphs:
        """Visible subgraph descriptors plus immediate children, keyed by node id; not per-subgraph schemas.

        Read xray=1, then once at the available depth if recurse needs it. Namespace matches exactly,
        plus colon-delimited descendants when recursing. Refusals propagate without retries.
        """
        if namespace is not None and not isinstance(namespace, str):
            raise self._c._error(None, "invalid_request", "namespace must be a string or None.")
        if not isinstance(recurse, bool):
            raise self._c._error(None, "invalid_request", "recurse must be a boolean.")
        entry_id = self._entry_id(assistant_id)
        graph = self._c.graph(entry_id, xray=1)
        xray = graph.get("xray") if isinstance(graph, dict) else None
        available = xray.get("available") if isinstance(xray, dict) else None
        if recurse and type(available) in (int, float) and available > 1:
            graph = self._c.graph(entry_id, xray=available)
        nodes = graph.get("nodes") if isinstance(graph, dict) else None
        edges = graph.get("edges") if isinstance(graph, dict) else None
        nodes = nodes if isinstance(nodes, list) else []
        edges = edges if isinstance(edges, list) else []
        result: AssistantSubgraphs = {}
        for node in nodes:
            if not isinstance(node, dict) or not isinstance(node.get("id"), str) or not isinstance(node.get("subgraph"), dict):
                continue
            node_id = node["id"]
            if namespace is not None and node_id != namespace and not (recurse and node_id.startswith(namespace + ":")):
                continue
            result[node_id] = {
                **node["subgraph"],
                "nodes": [child for child in nodes if isinstance(child, dict) and child.get("parentId") == node_id],
                "edges": [edge for edge in edges if isinstance(edge, dict) and edge.get("parentId") == node_id],
            }
        return result
    def create(self, entry_id, body=_MISSING, *, config=None, context=None, metadata=None, assistant_id=None, if_exists=None,
               name=None, description=None) -> Assistant:
        """Create a named assistant for an entry (LangGraph's graph_id).

        With a second positional dict and no keyword, that dict is the request body, sent as given. With any
        LangGraph keyword, or config passed by keyword, this is LangGraph's form: name (the entry id when left out),
        description, metadata, context (the version's config.context, checked against the entry's context schema), and
        config={"configurable": {...}} where model, instructions, tools and nodes set those assistant settings and other
        keys become its flat configurable settings. assistant_id is the new assistant's id (1–128 of A-Z a-z 0-9 _ : . -,
        not starting with a dot or dash); when it is taken, if_exists="raise" (the default) is a 409 preset_exists and
        if_exists="do_nothing" returns that assistant as it is. A deleted assistant's id can be used again. A config key other
        than configurable, or a malformed value, raises invalid_request before any request. Passing a body and keywords
        together is refused.
        """
        keywords = {"config": config, "context": context, "metadata": metadata, "assistant_id": assistant_id,
                    "if_exists": if_exists, "name": name, "description": description}
        if not any(value is not None for value in keywords.values()):
            if body is _MISSING:
                raise self._c._error(None, "invalid_request", "Pass a request body, or LangGraph's keywords such as name and config.")
            return self._c.request("POST", f"/studio/v1/entries/{_id(entry_id)}/presets", body)
        if body is not _MISSING:
            raise self._c._error(None, "invalid_request", "Pass a request body or LangGraph's keywords, not both.")
        try:
            request = create_body(entry_id, config=config, metadata=metadata, name=name, description=description,
                                  context=context, assistant_id=assistant_id, if_exists=if_exists)
        except ValueError as error:
            raise self._c._error(None, "invalid_request", str(error)) from None
        return self._c.request("POST", f"/studio/v1/entries/{_id(entry_id)}/presets", request)
    def create_version(self, assistant_id, body) -> Assistant:
        """Create and activate the next version, sent as given. config, when given, is the whole configuration (it
        replaces the previous one and does not merge); without it the latest is kept. The body may also set context or
        metadata on it and change name, description (None clears it) or entryId (the entry the assistant moves to)."""
        if not isinstance(body, dict):
            raise self._c._error(None, "invalid_request", "An assistant version body is a JSON object.")
        return self._c.request("POST", f"/studio/v1/presets/{_id(assistant_id)}/versions", body)
    def update(self, assistant_id, body=_MISSING, *, graph_id=None, config=None, context=None, metadata=None, name=None,
               description=None) -> Assistant:
        """LangGraph's name for create_version: add the next version, make it active and return the assistant.

        With a body and no keyword, the body is sent as given, as create_version sends it (config, when given, is the
        whole configuration: it replaces and does not merge).
        With any LangGraph keyword, or config passed by keyword, this is LangGraph's form: config, when given, is the
        whole configuration with the same mapping as create, plus metadata; without it the server keeps the latest
        configuration and sets metadata on it. context sets the run context, name and description rename and describe
        the assistant, and graph_id moves it to that entry (404 entry_not_found when the deployment has none; the
        configuration is checked against the new entry). A malformed value raises invalid_request before any request.
        """
        keywords = {"graph_id": graph_id, "config": config, "context": context, "metadata": metadata, "name": name,
                    "description": description}
        if not any(value is not None for value in keywords.values()):
            if body is _MISSING:
                raise self._c._error(None, "invalid_request", "Pass a request body, or LangGraph's keywords such as config.")
            return self.create_version(assistant_id, body)
        if body is not _MISSING:
            raise self._c._error(None, "invalid_request", "Pass a request body or LangGraph's keywords, not both.")
        try:
            request = update_body(config=config, metadata=metadata, name=name, description=description, graph_id=graph_id,
                                  context=context)
        except ValueError as error:
            raise self._c._error(None, "invalid_request", str(error)) from None
        return self.create_version(assistant_id, request)
    def activate(self, assistant_id, version) -> Assistant: return self._c.request("POST", f"/studio/v1/presets/{_id(assistant_id)}/activate", {"version": version})
    def diff(self, assistant_id, from_version, to_version) -> AssistantDiff: return self._c.request("GET", f"/studio/v1/presets/{_id(assistant_id)}/diff" + _query({"from": from_version, "to": to_version}))
    def set_default(self, entry_id, assistant_id) -> AssistantCatalog:
        # The route answers with the entry, the preset and its version; the catalog is read from the list route.
        result = self._c.request("POST", f"/studio/v1/entries/{_id(entry_id)}/presets/default", {"presetId": assistant_id})
        summary = {"entryId": result.get("entryId"), "presetId": result.get("presetId"), "version": result.get("version")}
        try:
            catalog = self.list(entry_id)
        except Exception as error:
            raise RemoteDefaultSetError(summary, error) from error
        # A catalog that hides the preset that was set (the caller's policy filters it) is a failed read too.
        if isinstance(summary["presetId"], str) and not any(item.get("id") == summary["presetId"] for item in catalog.get("presets", [])):
            raise RemoteDefaultSetError(summary, None, 200)
        return catalog
    def delete(self, assistant_id) -> AssistantDeleted: return self._c.request("DELETE", f"/studio/v1/presets/{_id(assistant_id)}")
    def search(self, *, entry=None, graph_id=None, name=None, metadata=None, limit=10, offset=0, sort_by=None, sort_order=None) -> List[Assistant]:
        """Search on the server (POST /studio/v1/presets/search) and return the assistants of the page.

        name is a case-insensitive part of the assistant name (the server matches it); metadata must equal
        the active version's config.metadata values exactly. graph_id aliases entry (sent as entryId);
        conflicting aliases or invalid options raise ValueError or invalid_request before any request.
        sort_by is created_at, updated_at or name (createdAt and updatedAt also work); sort_order is asc or
        desc and defaults to asc when sort_by is given. Without sort_by the server order is newest first.
        offset is 0 or more and limit 1 to 1000; a limit above 100 is read 100 at a time, each page
        stopping early when the server has no more. An auth allow that carries a filter is refused with 403
        (assistants cannot be scoped). A refusal raises; nothing is retried.
        """
        fields = {"created_at": "createdAt", "updated_at": "updatedAt", "name": "name",
                  "createdAt": "createdAt", "updatedAt": "updatedAt"}
        if sort_by is not None and (not isinstance(sort_by, str) or sort_by not in fields):
            raise ValueError("sort_by must be created_at, updated_at, name, createdAt or updatedAt.")
        if sort_order is not None and (not isinstance(sort_order, str) or sort_order not in ("asc", "desc")):
            raise ValueError("sort_order must be asc or desc.")
        entry = self._entry(entry, graph_id)
        self._page(limit, offset)
        body = self._filters(entry, name, metadata)
        if sort_by is not None:
            body["sortBy"] = fields[sort_by]
            body["sortOrder"] = "asc" if sort_order is None else sort_order
        elif sort_order is not None:
            body["sortOrder"] = sort_order
        found: List[Assistant] = []
        while len(found) < limit:
            asked = min(100, limit - len(found))
            answer = self._c.request("POST", "/studio/v1/presets/search", {**body, "limit": asked, "offset": offset + len(found)})
            presets = answer.get("presets") if isinstance(answer, dict) else None
            total = answer.get("total") if isinstance(answer, dict) else None
            if not isinstance(presets, list) or type(total) is not int or total < 0:
                raise self._c._error(None, "invalid_response", "The server returned a search answer without a presets list and a non-negative whole total.")
            found.extend(presets)
            if len(presets) < asked or offset + len(found) >= total:
                break
        return found

    def _page(self, limit, offset):
        if type(limit) is not int or not 1 <= limit <= 1000 or type(offset) is not int or offset < 0:
            raise self._c._error(None, "invalid_request", "limit is a whole number from 1 to 1000 and offset a whole number of 0 or more.")
        return slice(offset, offset + limit)
    def get_versions(self, assistant_id, metadata=None, limit=10, offset=0) -> List[AssistantVersion]:
        """The assistant's saved versions, newest first, after offset and up to limit (1 to 1000); one read of get.

        Arguments follow LangGraph's get_versions: assistant_id, metadata, limit, offset. With metadata (a JSON object) only the
        versions whose own config.metadata holds every key, equal as JSON, are kept. The server has no versions route that
        filters, so the filter runs here on that one read, before offset and limit.
        """
        if metadata is not None and not isinstance(metadata, dict):
            raise self._c._error(None, "invalid_request", "metadata is an object of keys and the values they must equal.")
        page = self._page(limit, offset)
        found = self.get(assistant_id)["versions"]
        if metadata:
            found = [item for item in found if _holds_metadata(item, metadata)]
        return sorted(found, key=lambda version: version["version"], reverse=True)[page]
    def set_latest(self, assistant_id, version) -> Assistant:
        """Makes version the assistant's active one, as activate does."""
        return self.activate(assistant_id, version)
    def count(self, *, entry=None, graph_id=None, name=None, metadata=None) -> int:
        """How many assistants match the filters, counted by the server (POST /studio/v1/presets/count).

        The filters are those of search: graph_id aliases entry (sent as entryId) and must agree with it when both
        are supplied, name is a case-insensitive part of the name and metadata must equal the active version's
        config.metadata values. Invalid filters raise ValueError or invalid_request before any request, as search
        does. An auth allow that carries a filter is refused with 403.
        """
        answer = self._c.request("POST", "/studio/v1/presets/count", self._filters(self._entry(entry, graph_id), name, metadata))
        count = answer.get("count") if isinstance(answer, dict) else None
        if type(count) is not int or count < 0:
            raise self._c._error(None, "invalid_response", "The server returned a count that is not a non-negative whole number.")
        return count
    @staticmethod
    def _entry(entry, graph_id):
        """The entry filter of search and count: entry, or LangGraph's alias graph_id (a non-empty string) agreeing with it."""
        if graph_id is None:
            return entry
        if not isinstance(graph_id, str) or not graph_id:
            raise ValueError("graph_id must be a non-empty string.")
        if entry is not None and entry != graph_id:
            raise ValueError("entry and graph_id must agree when both are supplied.")
        return graph_id
    def _filters(self, entry, name, metadata):
        if name is not None and not isinstance(name, str) or metadata is not None and not isinstance(metadata, dict):
            raise self._c._error(None, "invalid_request", "name is a string and metadata a JSON object.")
        body = {}
        if entry is not None:
            body["entryId"] = entry
        if name is not None:
            body["name"] = name
        if metadata is not None:
            body["metadata"] = metadata
        return body

class _Interrupts:
    def __init__(self, client): self._c = client
    def list(self, *, status=None, run_id=None, thread_id=None) -> InterruptList: return self._c.request("GET", "/studio/v1/interrupts" + _query({"status": status, "runId": run_id, "threadId": thread_id}))
    def get(self, interrupt_id) -> Interrupt: return self._c.request("GET", f"/studio/v1/interrupts/{_id(interrupt_id)}")
    def resolve(self, interrupt_id, body, *, background=False, idempotency_key=None) -> InterruptResolved:
        return self._c.request("POST", f"/studio/v1/interrupts/{_id(interrupt_id)}/resolve", body, {**({"prefer": "respond-async"} if background else {}), **_key(idempotency_key)})
    def resolve_many(self, items: List[InterruptResolution], *, background=False, idempotency_key=None) -> InterruptsResolved:
        """Resolve a non-empty batch atomically; return ordered receipts without retries."""
        if not isinstance(items, list) or not items:
            raise self._c._error(None, "invalid_request", "items must be a non-empty list of interrupt resolutions.")
        for item in items:
            if not (isinstance(item, dict) and "interruptId" in item and isinstance(item["interruptId"], str) and item["interruptId"].strip()):
                raise self._c._error(None, "invalid_request", "Each resolution must be an object with a non-empty interruptId string.")
        return self._c.request("POST", "/studio/v1/interrupts/resolve", {"resolutions": items}, _run_headers(background, idempotency_key))

_THREAD_SORTS = ("updatedAt", "createdAt", "name", "id", "status")
_THREAD_SORT_ALIASES = {"created_at": "createdAt", "updated_at": "updatedAt", "thread_id": "id"}
_LANGGRAPH_INTERRUPTED = ("interrupted", "paused", "waiting")
_THREAD_SELECT_ALIASES = {"thread_id": "id", "created_at": "createdAt", "updated_at": "updatedAt"}

class _Receipts:
    def __init__(self, client): self._c = client
    def list(self, *, run_id: Optional[str] = None, thread_id: Optional[str] = None, interrupt_id: Optional[str] = None, limit: Optional[int] = None) -> ReceiptList:
        """The audit trail, newest first; filters and limit (1 to 1000) are checked before any request."""
        for name, value in (("run_id", run_id), ("thread_id", thread_id), ("interrupt_id", interrupt_id)):
            if value is not None and (not isinstance(value, str) or not value):
                raise self._c._error(None, "invalid_request", f"{name} is a non-empty string.")
        if limit is not None and (type(limit) is not int or not 1 <= limit <= 1000):
            raise self._c._error(None, "invalid_request", "limit is a whole number from 1 to 1000.")
        return self._c.request("GET", "/studio/v1/receipts" + _query({"runId": run_id, "threadId": thread_id, "interruptId": interrupt_id, "limit": limit}))
    def verify(self) -> ReceiptVerification:
        """Re-reads every stored receipt and checks the hash chain; a break names the first receipt that no longer holds."""
        return self._c.request("POST", "/studio/v1/receipts/verify")

_THREAD_COUNT_FILTERS = ("search", "entry", "status", "metadata", "values", "ids")

class _Threads:
    def __init__(self, client): self._c = client
    def create(self, body=None, *, idempotency_key=None, thread_id=None, if_exists=None, metadata=None, graph_id=None, ttl=None,
               supersteps=None) -> Thread:
        """Create with an optional caller id and raise (default) or do_nothing conflict policy.

        if_exists requires an id. do_nothing returns a visible existing thread unchanged,
        ignoring the other creation fields. Options are checked before dispatch, including
        through the async facade. Set each option in the body or by keyword, not both.

        LangGraph's keywords: metadata is sent as metadata; graph_id (the entry id) as entryId;
        ttl, an int number of minutes or a mapping {"strategy": "delete", "ttl": minutes}
        (strategy defaults to delete), as {"strategy": "delete", "ttlMinutes": minutes}, from 1
        to 525600 (one year). Under omega serve the thread is deleted once that many minutes pass
        without activity. supersteps is not supported by this server and is refused.
        """
        if body is not None and not isinstance(body, dict):
            raise TypeError("A thread create body is a JSON object.")
        if supersteps is not None:
            raise ValueError("supersteps is not supported by this server: create the thread, then run it or use update_state.")
        payload = {} if body is None else dict(body)
        _body_ttl(payload, create=True)
        for field, value in (("threadId", thread_id), ("ifExists", if_exists)):
            if value is not None:
                if field in payload:
                    raise ValueError("Set threadId and ifExists in the body or by keyword, not both.")
                payload[field] = value
        if graph_id is not None and (not isinstance(graph_id, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}", graph_id)):
            raise ValueError("graph_id is the entry id: 1–64 ASCII letters, digits, _, . or -, starting with a letter or digit.")
        _thread_keywords(payload, (("metadata", "metadata", metadata), ("entryId", "graph_id", None if graph_id is None else str.__str__(graph_id)), ("ttl", "ttl", ttl)))
        if "threadId" in payload and not (isinstance(payload["threadId"], str) and re.fullmatch(r"[A-Za-z0-9_:][A-Za-z0-9_.:-]{0,127}", payload["threadId"])):
            raise ValueError("threadId must be 1–128 ASCII id characters, without a leading dot or dash.")
        if "ifExists" in payload and ("threadId" not in payload or not isinstance(payload["ifExists"], str) or payload["ifExists"] not in ("raise", "do_nothing")):
            raise ValueError("ifExists requires threadId and must be raise or do_nothing.")
        return self._c.request("POST", "/studio/v1/threads", payload, _key(idempotency_key))
    @overload
    def list(self, *, select: Sequence[ThreadField], **filters) -> ThreadSelectedList: ...
    @overload
    def list(self, *, select: None = None, **filters) -> ThreadList: ...
    def list(self, **filters) -> Union[ThreadList, ThreadSelectedList]:
        """One page of threads. ids (1 to 100 thread ids) and select (thread field names) are lists or tuples, sent
        comma-joined without duplicates; with select, each thread is a ThreadSelected."""
        self._check_values(filters.get("values"), filters.get("extract"))
        filters = {name: (self._ids(value) if name == "ids" else self._select(value) if name == "select" else value)
                   for name, value in filters.items()}
        return self._c.request("GET", "/studio/v1/threads" + _query(filters))
    def _ids(self, ids):
        """1 to 100 distinct nonblank thread ids without commas, comma-joined in order; None leaves ids out."""
        if ids is None:
            return None
        message = "ids is a list of 1 to 100 nonblank thread id strings without commas."
        if not isinstance(ids, (list, tuple)) or any(not isinstance(item, str) or not item.strip() or "," in item for item in ids):
            raise self._c._error(None, "invalid_request", message)
        distinct = list(dict.fromkeys(ids))
        if not 1 <= len(distinct) <= 100:
            raise self._c._error(None, "invalid_request", message)
        return ",".join(distinct)
    def _select(self, select):
        """1 or more of the server's thread fields, comma-joined in order without duplicates; None leaves select out."""
        if select is None:
            return None
        if not isinstance(select, (list, tuple)) or not select or any(not isinstance(field, str) or field not in types.THREAD_FIELDS for field in select):
            raise self._c._error(None, "invalid_request", "select is a list of 1 or more thread fields: " + ", ".join(types.THREAD_FIELDS) + ".")
        return ",".join(dict.fromkeys(select))
    def _check_values(self, values, extract):
        """values is a dict of top-level state keys; extract is a dict of at most 10 alias -> path strings."""
        if values is not None and not isinstance(values, dict):
            raise self._c._error(None, "invalid_request", "values is a JSON object of top-level state keys.")
        if extract is not None and (not isinstance(extract, dict) or len(extract) > 10 or any(
                not isinstance(alias, str) or not isinstance(path, str) for alias, path in extract.items())):
            raise self._c._error(None, "invalid_request", "extract is a JSON object of at most 10 alias to path strings.")
    def count(self, **filters) -> int:
        """The number of matching threads from one POST /studio/v1/threads/count.

        Filters are search, entry, status, metadata, values and ids (None is left out). Pagination, sorting, selection and
        extraction options are refused before any request, as is a filter of the wrong type; every refusal is a ValueError.
        """
        if any(name in filters for name in ("limit", "offset", "sort", "order")):
            raise ValueError("threads.count does not accept limit, offset, sort or order.")
        if "extract" in filters:
            raise ValueError("threads.count does not accept extract; only a thread list answers it.")
        if "select" in filters:
            raise ValueError("threads.count does not accept select; only a thread list answers it.")
        unknown = [name for name in filters if name not in _THREAD_COUNT_FILTERS]
        if unknown:
            raise ValueError("threads.count takes only " + ", ".join(_THREAD_COUNT_FILTERS) + f", not {unknown[0]}.")
        body = {name: value for name, value in filters.items() if value is not None and name in _THREAD_COUNT_FILTERS}
        for name in ("search", "entry", "status"):
            if name in body and not isinstance(body[name], str):
                raise ValueError(f"{name} must be a string.")
        for name in ("metadata", "values"):
            if name in body and not isinstance(body[name], dict):
                raise ValueError(f"{name} must be a JSON object.")
        if "ids" in body and (not isinstance(body["ids"], (list, tuple)) or not body["ids"] or any(not isinstance(i, str) for i in body["ids"])):
            raise ValueError("ids must be a list of thread id strings.")
        if "ids" in body:
            body["ids"] = list(body["ids"])
            # The server takes 1 to 100 distinct thread ids (duplicates are dropped before the limit) in its id grammar.
            if len(set(body["ids"])) > 100 or not all(re.fullmatch(r"[A-Za-z0-9_:][A-Za-z0-9_.:-]{0,127}", i) for i in body["ids"]):
                raise ValueError("ids must be a list of 1 to 100 distinct thread ids of 1–128 ASCII id characters, without a leading dot or dash.")
        answer = self._c.request("POST", "/studio/v1/threads/count", body)
        if not isinstance(answer, dict) or "count" not in answer or type(answer["count"]) is not int or answer["count"] < 0:
            raise self._c._error(None, "invalid_response", "The server returned a thread count that is not a nonnegative integer.")
        return answer["count"]
    @overload
    def search(self, *, metadata=None, values=None, ids=None, status=None, limit=10, offset=0, sort_by=None, sort_order=None,
               select: Sequence[ThreadField], extract=None) -> List[ThreadSelected]: ...
    @overload
    def search(self, *, metadata=None, values=None, ids=None, status=None, limit=10, offset=0, sort_by=None, sort_order=None,
               select: None = None, extract=None) -> List[Thread]: ...
    def search(self, *, metadata=None, values=None, ids=None, status=None, limit=10, offset=0, sort_by=None, sort_order=None,
               select=None, extract=None) -> Union[List[Thread], List[ThreadSelected]]:
        """list with LangGraph's names, answering the list of threads (the page's threads) rather than the page: sort_by is sent as sort (updatedAt, createdAt or name) and sort_order as order
        (asc or desc), both checked before any request. The server judges the rest; it allows limit 1 to 200."""
        sort_by = _THREAD_SORT_ALIASES.get(sort_by, sort_by) if isinstance(sort_by, str) else sort_by
        if not (sort_by is None or isinstance(sort_by, str) and sort_by in _THREAD_SORTS) or not (sort_order is None or isinstance(sort_order, str) and sort_order in ("asc", "desc")):
            raise self._c._error(None, "invalid_request", "sort_by is one of " + ", ".join(_THREAD_SORTS) + " (also written updated_at, created_at and thread_id); sort_order is asc or desc.")
        # LangGraph's field names thread_id, created_at and updated_at stand for id, createdAt and updatedAt: the request
        # names the Omega fields, and each thread keeps them and gains the alias keys that were asked for.
        asked = {}
        if isinstance(select, (list, tuple)):
            asked = {alias: _THREAD_SELECT_ALIASES[alias] for alias in select if isinstance(alias, str) and alias in _THREAD_SELECT_ALIASES}
            select = [_THREAD_SELECT_ALIASES.get(field, field) if isinstance(field, str) else field for field in select]
        # LangGraph's interrupted covers the Omega statuses that mean it; the list parameter is one request.
        status = ",".join(_LANGGRAPH_INTERRUPTED) if status == "interrupted" else status
        page = self.list(metadata=metadata, values=values, extract=extract, ids=ids, select=select, status=status, limit=limit,
                         offset=offset, sort=sort_by, order=sort_order)
        if asked and isinstance(page, dict) and isinstance(page.get("threads"), list):
            for thread in page["threads"]:
                if isinstance(thread, dict):
                    thread.update({alias: thread[name] for alias, name in asked.items() if name in thread and alias not in thread})
        # LangGraph's search is a list of threads, as runs.list is; list is the Omega form and keeps the page.
        return page["threads"] if isinstance(page, dict) and isinstance(page.get("threads"), list) else page
    def get(self, thread_id, *, include=None) -> Thread:
        """One thread. include is LangGraph's list of extra fields; only "ttl" is meaningful and every read already carries it,
        so a list of strings is accepted and ignored. Another type is refused by name before any request."""
        if include is not None and (not isinstance(include, (list, tuple)) or any(not isinstance(item, str) for item in include)):
            raise self._c._error(None, "invalid_request", "include is a list of field name strings; only \"ttl\" is meaningful and it is always returned.")
        return self._c.request("GET", f"/studio/v1/threads/{_id(thread_id)}")
    def update(self, thread_id, body=None, *, metadata=None, ttl=None) -> Thread:
        """Change a thread's name, metadata, model or ttl; one request, checked before dispatch.

        metadata replaces the thread's metadata. ttl takes the same forms as on create; ttl=None
        sends nothing, and a body {"ttl": None} clears the thread's own ttl. Set each field in
        the body or by keyword, not both. A call with nothing to change raises ValueError.
        """
        if body is not None and not isinstance(body, dict):
            raise TypeError("A thread update body is a JSON object.")
        payload = {} if body is None else dict(body)
        _body_ttl(payload, create=False)
        _thread_keywords(payload, (("metadata", "metadata", metadata), ("ttl", "ttl", ttl)))
        if not payload:
            raise ValueError("threads.update needs a name, metadata, model or ttl to change.")
        return self._c.request("PATCH", f"/studio/v1/threads/{_id(thread_id)}", payload)
    def delete(self, thread_id) -> ThreadDeleted: return self._c.request("DELETE", f"/studio/v1/threads/{_id(thread_id)}")
    def prune(self, thread_ids, *, strategy="delete") -> JsonObject:
        """Prune 1–100 distinct threads independently; return the server's answer unchanged.

        strategy "delete" (the default) deletes each thread with its runs and fills deleted. "keep_latest" (LangGraph's)
        keeps each thread and its newest checkpoint and removes older checkpoints: older runs that ended go, a waiting or
        paused run keeps its own; the answer's pruned lists each thread kept. Busy, missing and unauthorized threads are
        skipped, and keep_latest also skips a thread whose checkpoints Studio cannot trim (checkpoint_not_prunable).
        prunedCount counts the threads pruned. Invalid arguments fail before dispatch.
        """
        if not isinstance(strategy, str) or strategy not in ("delete", "keep_latest"):
            raise ValueError("threads.prune takes strategy delete or keep_latest.")
        if not isinstance(thread_ids, list) or not 1 <= len(thread_ids) <= 100:
            raise ValueError("threads.prune requires a list of 1 to 100 distinct nonempty thread ids.")
        if any(not isinstance(thread_id, str) or not thread_id for thread_id in thread_ids):
            raise ValueError("threads.prune requires nonempty string ids.")
        try:
            for thread_id in thread_ids:
                thread_id.encode("utf-8")
        except UnicodeEncodeError:
            raise ValueError("threads.prune requires well-formed Unicode ids.") from None
        if len(set(thread_ids)) != len(thread_ids):
            raise ValueError("threads.prune requires distinct ids.")
        return self._c.request("POST", "/studio/v1/threads/prune", {"threadIds": list(thread_ids), "strategy": strategy})
    def state(self, thread_id, *, checkpoint_id=None, subgraphs=False, checkpoint_ns=None) -> ThreadState:
        """Read current state, or a checkpoint belonging to this thread; one request with no retries.

        subgraphs=True adds `subgraphs` (or `subgraphsUnavailable`): the child states of the selected checkpoint.
        checkpoint_ns, a subgraph namespace as subgraphs=True reports it, reads that child's state instead ("" is none).
        """
        if checkpoint_id is not None and (not isinstance(checkpoint_id, str) or not checkpoint_id.strip()):
            raise ValueError("checkpoint_id must be a nonblank string.")
        checkpoint_ns = _checkpoint_ns(checkpoint_ns)
        if subgraphs is not True and subgraphs is not False:
            raise ValueError("subgraphs must be True or False.")
        # A str subclass (a str-backed Enum, say) is sent as its plain string value, the one that was checked.
        checkpoint_id = None if checkpoint_id is None else str.__str__(checkpoint_id)
        pairs = [*([] if checkpoint_id is None else [("checkpointId", checkpoint_id)]),
                 *([] if checkpoint_ns is None else [("checkpointNs", checkpoint_ns)]), *([("subgraphs", "true")] if subgraphs else [])]
        query = "?" + urlencode(pairs) if pairs else ""
        return self._c.request("GET", f"/studio/v1/threads/{_id(thread_id)}/state" + query)
    def get_state(self, thread_id, checkpoint=None, checkpoint_id=None, *, subgraphs=False, select=None) -> ThreadState:
        """Read state with an optional checkpoint_id or checkpoint dict (checkpoint_id/checkpointId, checkpoint_ns).

        Supplied ids must agree. A checkpoint_ns (a subgraph namespace as subgraphs=True reports it, "" for none) reads
        that child's state: at the named child checkpoint, else at the newest run's last checkpoint. subgraphs=True adds the child states of the selected checkpoint (the one named by
        checkpoint_id or checkpoint, else the newest run's last) as `subgraphs`, or `subgraphsUnavailable` for a run kind
        that records none; False or omission returns the unchanged state.
        The state keeps every key the server sent and gains LangGraph's beside them: checkpoint (thread_id, checkpoint_ns,
        checkpoint_id: the dict update_state returns, accepted back here), parent_checkpoint, created_at, metadata, tasks and
        interrupts (the values of the run's waiting output); a key the server sent is not replaced. select is a list of those
        or the Omega key names, and keeps only them; an unknown name is refused before any request.
        Invalid values raise ValueError before dispatch; unknown keywords and positional options raise TypeError.
        Server errors preserve status, code and details without retries. The async facade accepts the same keywords.
        """
        if subgraphs is not True and subgraphs is not False:
            raise ValueError("subgraphs must be True or False.")
        select = _thread_select(select, "threads.get_state")
        if isinstance(checkpoint_id, str):
            checkpoint_id = str.__str__(checkpoint_id)
        checkpoint_ns = None
        if checkpoint is not None:
            if not isinstance(checkpoint, dict) or not checkpoint or any(
                    key not in ("checkpoint_id", "checkpointId", "thread_id", "checkpoint_ns", "checkpoint_map") for key in dict.keys(checkpoint)):
                raise ValueError("checkpoint must contain only checkpoint_id, checkpointId, checkpoint_ns (and the thread_id and checkpoint_map of a LangGraph checkpoint).")
            checkpoint_ns = _checkpoint_ns(dict.get(checkpoint, "checkpoint_ns"))
            if checkpoint_ns is None and "checkpoint_id" not in checkpoint and "checkpointId" not in checkpoint:
                raise ValueError("checkpoint needs checkpoint_id, checkpointId or a checkpoint_ns.")
            for key in ("checkpoint_id", "checkpointId"):
                if key not in checkpoint:
                    continue
                value = dict.__getitem__(checkpoint, key)
                if not isinstance(value, str) or not value.strip():
                    raise ValueError("checkpoint ids must be nonblank strings.")
                value = str.__str__(value)
                if checkpoint_id is not None and checkpoint_id != value:
                    raise ValueError("Conflicting checkpoint ids are not supported.")
                checkpoint_id = value
        state = _langgraph_state(self.state(thread_id, checkpoint_id=checkpoint_id, subgraphs=subgraphs, checkpoint_ns=checkpoint_ns))
        if select is None or "interrupts" in select:
            state = self._interrupt_row_ids(state)
        return state if select is None else _pick_selected(state, select)
    def _interrupt_row_ids(self, state):
        """The interrupts of a LangGraph-shaped state with the ids of the interrupts list: each entry takes the id of the pending
        row of this run that it names, by (in order) its own id as a bridged LangGraph interrupt (langgraph:id:<id>), the resumeKey
        or id of a wait or approval, the approvalId of an approval, or its id as given. A bridged interrupt with no id of its own
        takes the run's one LangGraph row. With no such row an entry keeps the id it has, else the store's base id:
        runId:wait:<resumeKey>, runId:approval:<approvalId>, runId:wait:langgraph:id:<id>. A list that cannot be read leaves
        every entry as it was."""
        interrupts = state.get("interrupts") if isinstance(state, dict) else None
        run_id, thread = state.get("runId") if isinstance(state, dict) else None, state.get("threadId") if isinstance(state, dict) else None
        if not isinstance(interrupts, list) or not interrupts or not isinstance(run_id, str) or not isinstance(thread, str):
            return state
        try:
            listed = self._c.interrupts.list(status="pending", thread_id=thread)
        except Exception:
            return state
        rows = listed.get("interrupts") if isinstance(listed, dict) and isinstance(listed.get("interrupts"), list) else []
        own = [item for item in rows if isinstance(item, dict) and item.get("runId") == run_id]
        bridged = [item for item in own if (_text(item.get("key")) or "").startswith(_LANGGRAPH_KEY)]
        found = []
        for entry in interrupts:
            value, given = entry.get("value"), _text(entry.get("id"))
            held = value if isinstance(value, dict) else {}
            kind = held.get("kind")
            named = kind in ("wait", "approval")
            approval_id = _text(held.get("approvalId")) if kind == "approval" else None
            keys = [key for key in (None if given is None else _LANGGRAPH_KEY + given, _text(held.get("resumeKey")) if named else None,
                                    _text(held.get("id")) if named else None, approval_id, given) if key is not None]
            row = next((item for key in keys for item in own if item.get("key") == key), None)
            if row is None and not keys and not named and len(bridged) == 1:
                row = bridged[0]
            if row is not None and _text(row.get("id")):
                found.append({"value": value, "id": row["id"]})
            elif named and _text(held.get("id")):
                found.append({"value": value, "id": held["id"]} if given is None else entry)
            elif approval_id is not None:
                found.append({"value": value, "id": f"{run_id}:approval:{approval_id}"})
            elif kind == "wait" and _text(held.get("resumeKey")):
                found.append({"value": value, "id": f"{run_id}:wait:{held['resumeKey']}"})
            elif not named and given is not None:
                found.append({"value": value, "id": f"{run_id}:wait:{_LANGGRAPH_KEY}{given}"})
            else:
                found.append(entry)
        return {**state, "interrupts": found}
    def update_state(self, thread_id, values, *, as_node=None, checkpoint=None, checkpoint_id=None) -> JsonObject:
        """Write values as a node's output at a checkpoint of the thread's newest run; returns the new paused run and its state.

        Name the checkpoint with checkpoint_id, or with LangGraph's checkpoint dict (checkpoint_id or checkpointId, and a
        checkpoint_ns: the namespace of a child at any depth to write into, such as "parent:child", "" for none). Supplied ids must agree. An unknown key or a
        blank id raises ValueError before dispatch. A namespace without an id is sent as given: the server writes at that namespace's
        newest writable checkpoint, as LangGraph's update_state does. values is a dict of 1 to 100 keys, or a list of one such dict; None is refused because the server has
        no empty write. The answer keeps run, plan and state and gains checkpoint (thread_id, checkpoint_ns, checkpoint_id),
        which get_state takes as its checkpoint argument (left out when the server names no checkpoint).
        """
        if checkpoint_id is not None:
            if not isinstance(checkpoint_id, str) or not checkpoint_id.strip():
                raise ValueError("checkpoint_id must be a nonblank string.")
            checkpoint_id = str.__str__(checkpoint_id)
        checkpoint_ns = None
        if checkpoint is not None:
            if not isinstance(checkpoint, dict) or not checkpoint or any(
                    key not in ("checkpoint_id", "checkpointId", "checkpoint_ns", "checkpoint_map") for key in dict.keys(checkpoint)):
                raise ValueError("checkpoint must contain only checkpoint_id, checkpointId, checkpoint_ns or checkpoint_map.")
            checkpoint_ns = _checkpoint_ns(dict.get(checkpoint, "checkpoint_ns"))
            if checkpoint_ns is None and "checkpoint_id" not in checkpoint and "checkpointId" not in checkpoint:
                raise ValueError("checkpoint needs checkpoint_id, checkpointId or a checkpoint_ns.")
            for key in ("checkpoint_id", "checkpointId"):
                if key not in checkpoint:
                    continue
                value = dict.__getitem__(checkpoint, key)
                if not isinstance(value, str) or not value.strip():
                    raise ValueError("checkpoint ids must be nonblank strings.")
                value = str.__str__(value)
                if checkpoint_id is not None and checkpoint_id != value:
                    raise ValueError("Conflicting checkpoint ids are not supported.")
                checkpoint_id = value
        if isinstance(values, (list, tuple)) and len(values) == 1:
            values = values[0]
        if not isinstance(values, dict):
            raise ValueError("values must be a dict of 1 to 100 keys (or a list of one such dict; the server judges the key count): "
                             "the server writes a node's output and has no empty write, so None is refused.")
        body = {"values": values, **({} if as_node is None else {"asNode": as_node}),
                **({} if checkpoint_id is None else {"checkpointId": checkpoint_id}),
                **({} if checkpoint_ns is None else {"checkpointNs": checkpoint_ns})}
        written = self._c.request("POST", f"/studio/v1/threads/{_id(thread_id)}/state", body)
        if isinstance(written, dict) and "checkpoint" not in written:
            state, run = written.get("state"), written.get("run")
            written_id = state.get("checkpointId") if isinstance(state, dict) else None
            if written_id is None and isinstance(run, dict):
                written_id = run.get("lastCheckpointId")
        else:
            written_id = None
        if written_id is not None:
            written = {**written, "checkpoint": {"thread_id": thread_id, "checkpoint_ns": checkpoint_ns or "", "checkpoint_id": written_id, "checkpoint_map": {}}}
        return written
    def history(self, thread_id, *, limit=None, before=None) -> HistoryPage: return self._c.request("GET", f"/studio/v1/threads/{_id(thread_id)}/history" + _query({"limit": limit, "before": before}))
    def get_history(self, thread_id, *args, limit=None, before=None, metadata=None, checkpoint=None, select=None, **options) -> List[ThreadHistoryState]:
        """LangGraph's name for history, answering a list of ThreadState (one page of it), without automatic paging or retries.
        Each item is the checkpoint's native LangGraph view where the server sent one, else values, next, tasks, interrupts,
        created_at, checkpoint, parent_checkpoint (the next older item of the page, else None) and metadata. An older page
        starts with before=<last item>["checkpoint"]. history is the Omega form and answers the page unchanged.

        metadata keeps only items whose metadata holds every key with an equal value; it is sent as one JSON
        query value and applied before before and limit. checkpoint starts the page at that checkpoint (inclusive),
        then older ones: a checkpoint id, or a dict with checkpoint_id, checkpoint_ns or both; a checkpoint_ns (a subgraph
        namespace, "" for none) lists that subgraph's checkpoints instead, from checkpoint_id when given.
        Each item's metadata holds source ("input" for the initial boundary at superstep -1, "loop" otherwise),
        step (the superstep) and run_id, plus the top-level keys of the metadata its run was started with (the
        checkpoint's three keys win). Only limit, before, metadata and checkpoint keywords are supported; other
        arguments, before with checkpoint, and a bad metadata or checkpoint value raise before dispatch.
        before is a checkpoint id, or LangGraph's config {"configurable": {"checkpoint_id": id}} or checkpoint
        ({"checkpoint_id": id} or {"checkpointId": id}), sent as the id. select is a list of key names (the names get_state's
        select takes, or values.<key>); each item keeps only those it has. An unknown name is refused before any request.
        """
        if args or options:
            raise ValueError("threads.get_history accepts only limit, before, metadata, checkpoint and select keywords; other arguments are not supported.")
        select = _thread_select(select, "threads.get_history")
        checkpoint_id, checkpoint_ns = (None, None) if checkpoint is None else _history_checkpoint(checkpoint)
        before_id, resolved_ns = _history_before(before, checkpoint_ns)
        # A namespace-only selector pages with before, as the next page of that namespace.
        if before_id is not None and checkpoint_id is not None:
            raise ValueError("threads.get_history takes before or checkpoint, not both.")
        query = {"limit": limit, "before": before_id}
        if metadata is not None:
            if not isinstance(metadata, dict):
                raise TypeError("threads.get_history metadata must be a dict.")
            # json.dumps would turn non-str keys and tuples into other JSON (and can repeat a key): refuse them first.
            if not _json_data(metadata, 0):
                raise TypeError("threads.get_history metadata must hold only JSON values: str keys, lists, dicts, str, "
                                "numbers, bool and None, at most 64 levels deep.")
            try:
                query["metadata"] = json.dumps(metadata, separators=(",", ":"), allow_nan=False)
            except TypeError:
                raise TypeError("threads.get_history metadata must hold only JSON values.") from None
            except ValueError:
                raise ValueError("threads.get_history metadata must hold only finite JSON numbers.") from None
        if checkpoint_id is not None:
            query["checkpoint"] = checkpoint_id
        if resolved_ns is not None:
            query["checkpointNs"] = resolved_ns
        page = self._c.request("GET", f"/studio/v1/threads/{_id(thread_id)}/history" + _query(query))
        if not isinstance(page, dict) or not isinstance(page.get("items"), list):
            return page
        # LangGraph's history is a list of ThreadState; history is the Omega form and keeps the page.
        items = page["items"]
        states = [_history_state(item, items[index + 1] if index + 1 < len(items) else None, thread_id) for index, item in enumerate(items)]
        return states if select is None else [_pick_selected(state, select) for state in states]
    def copy(self, thread_id, body=None) -> Thread: return self._c.request("POST", f"/studio/v1/threads/{_id(thread_id)}/copy", {} if body is None else body)
    def stream(self, thread_id, **options) -> EventStream: return EventStream(self._c, f"/studio/v1/threads/{_id(thread_id)}/stream", kind="thread", **options)

_CHAT_MESSAGE_LIMIT = 32000

def _chat_text(value, name):
    """A string that is well-formed Unicode; the plain str value is returned."""
    if not isinstance(value, str):
        raise ValueError(f"{name} must be a string.")
    value = str.__str__(value)
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        raise ValueError(f"{name} must be well-formed Unicode.") from None
    return value

def _chat_id(value, name):
    value = _chat_text(value, name) if isinstance(value, str) else value
    if not isinstance(value, str) or not value:
        raise ValueError(f"{name} must be a nonempty string.")
    return value

def _chat_message(value):
    value = _chat_text(value, "message")
    if not value.strip(_JS_TRIMMED):
        raise ValueError("message must not be blank.")
    if len(value.encode("utf-16-le")) // 2 > _CHAT_MESSAGE_LIMIT:
        raise ValueError(f"message is at most {_CHAT_MESSAGE_LIMIT} characters.")
    return value

def _chat_options(model, preset, background, idempotency_key):
    """The body fields and headers shared by chat writes; each is checked before any request."""
    body = {}
    if model is not None:
        model = _chat_text(model, "model")
        if not 1 <= len(model.encode("utf-16-le")) // 2 <= 200 or any(c in _JS_TRIMMED for c in model) or model != "".join(model.split()):
            raise ValueError("model must be 1 to 200 characters with no whitespace.")
        body["model"] = model
    if preset is not _MISSING:
        if preset is None:
            body["preset"] = None
        else:
            if not isinstance(preset, Mapping) or any(not isinstance(k, str) or k not in ("id", "version") for k in preset):
                raise ValueError("preset must be null or an object with id and an optional version.")
            ref = {"id": _chat_id(preset.get("id"), "preset.id")}
            if "version" in preset:
                version = preset["version"]
                if type(version) is not int or version < 1:
                    raise ValueError("preset.version must be a positive integer.")
                ref["version"] = version
            body["preset"] = ref
    if not isinstance(background, bool):
        raise ValueError("background must be true or false.")
    if idempotency_key is not None:
        idempotency_key = _chat_id(idempotency_key, "idempotency_key")
        if not 0x21 <= min(map(ord, idempotency_key)) or max(map(ord, idempotency_key)) > 0x7e or len(idempotency_key) > 255:
            raise ValueError("idempotency_key must be 1 to 255 printable ASCII characters without spaces.")
    return body, _start_headers(background, idempotency_key)

class _ThreadChat:
    """The chat view of a thread and its writes: send, edit and retry each answer one run.

    Each call is one request without retries; invalid arguments raise ValueError before any request
    and unknown keywords raise TypeError. The reply streams on the run's own stream (runs.join_stream).
    A write answers the run (200 when done, 202 with background=True). Pass idempotency_key to make
    a repeated write return the same run. For after and preset, None is sent as null; leaving them out omits them.
    """
    def __init__(self, client): self._c = client
    def _path(self, thread_id, tail=""): return f"/studio/v1/threads/{_id(_chat_id(thread_id, 'thread_id'))}/chat{tail}"
    def _write(self, path, body, headers):
        """One POST that starts a chat run. A background write keeps the client's timeout; one that waits has none, as a waiting start has none."""
        if _asks_early(headers):
            return self._c._waiting("POST", path, body, headers, early=True)
        return self._c.request("POST", path, body, headers)
    def get(self, thread_id, *, leaf=None) -> ThreadChatView:
        """Read the transcript of the branch ending at leaf (a run id), or at the thread's newest reply."""
        path = self._path(thread_id)
        if leaf is not None:
            path += "?" + urlencode({"leaf": _chat_id(leaf, "leaf")})
        return self._c.request("GET", path)
    def send(self, thread_id, message, *, after=_MISSING, model=None, preset=_MISSING, background=False, idempotency_key=None) -> Run:
        """Say something after a reply (after: its run id; None starts at the top; omitted: the newest reply)."""
        path = self._path(thread_id, "/messages")
        body = {"message": _chat_message(message)}
        if after is not _MISSING and after is not None:
            after = _chat_id(after, "after")
        extra, headers = _chat_options(model, preset, background, idempotency_key)
        if after is not _MISSING:
            body["after"] = after
        return self._write(path, {**body, **extra}, headers)
    def edit(self, thread_id, turn_id, message, *, model=None, preset=_MISSING, background=False, idempotency_key=None) -> Run:
        """Send an edited message as a new branch after the same reply."""
        path = self._path(thread_id, f"/turns/{_id(_chat_id(turn_id, 'turn_id'))}/edit")
        body = {"message": _chat_message(message)}
        extra, headers = _chat_options(model, preset, background, idempotency_key)
        return self._write(path, {**body, **extra}, headers)
    def retry(self, thread_id, run_id, *, model=None, preset=_MISSING, background=False, idempotency_key=None) -> Run:
        """Run the same turn again as another attempt at the reply, optionally under another model or preset."""
        path = self._path(thread_id, f"/replies/{_id(_chat_id(run_id, 'run_id'))}/retry")
        body, headers = _chat_options(model, preset, background, idempotency_key)
        return self._write(path, body, headers)

_THREAD_TTL_MAX_MINUTES = 525600

def _thread_keywords(payload, keywords):
    """Add each keyword that is not None to the thread body as its field, refusing a field the body also sets."""
    for field, name, value in keywords:
        if value is None:
            continue
        if field in payload:
            raise ValueError(f"Set {field} in the body or as {name}, not both.")
        if field == "metadata":
            if not isinstance(value, Mapping):
                raise ValueError("metadata is a JSON object.")
            value = dict(value)
        elif field == "ttl":
            value = _thread_ttl(value)
        payload[field] = value

def _body_ttl(payload, *, create):
    """A ttl in the body takes the same forms as the keyword and is checked the same way; None clears it on update only."""
    if "ttl" not in payload:
        return
    if payload["ttl"] is None:
        if create:
            raise ValueError("A new thread's ttl is minutes or a ttl mapping; None clears a ttl on threads.update only.")
        return
    payload["ttl"] = _thread_ttl(payload["ttl"])

def _thread_ttl(value):
    """LangGraph's ttl forms as the server's {"strategy": "delete", "ttlMinutes": minutes}, checked before any request."""
    minutes = value
    if isinstance(value, Mapping):
        keys = set(value.keys())
        # LangGraph's {"ttl": minutes} defaults its strategy to delete; the server's {"ttlMinutes": minutes} needs it.
        if len(keys & {"ttl", "ttlMinutes"}) != 1 or not keys <= {"strategy", "ttl", "ttlMinutes"} or ("ttlMinutes" in keys and "strategy" not in keys):
            raise ValueError('A ttl mapping is LangGraph\'s {"strategy": "delete", "ttl": minutes} or the server\'s {"strategy": "delete", "ttlMinutes": minutes}.')
        strategy = value["strategy"] if "strategy" in keys else "delete"
        if not isinstance(strategy, str) or strategy != "delete":
            raise ValueError("ttl strategy is delete: the only thread ttl strategy this server has.")
        minutes = value["ttl"] if "ttl" in keys else value["ttlMinutes"]
    if isinstance(minutes, bool) or not isinstance(minutes, int) or not 1 <= minutes <= _THREAD_TTL_MAX_MINUTES:
        raise ValueError(f"A thread ttl is a whole number of minutes from 1 to {_THREAD_TTL_MAX_MINUTES} (one year).")
    if isinstance(value, Mapping) and "ttlMinutes" in value:
        # The server's own form keeps the caller's key order, so a body that was valid before sends the same bytes.
        return {key: "delete" if key == "strategy" else int(minutes) for key in value}
    return {"strategy": "delete", "ttlMinutes": int(minutes)}

def _json_data(value, depth):
    """Whether value is JSON that json.dumps writes as it is: str-keyed dicts, lists, str, numbers, bool and None (json.dumps refuses NaN)."""
    if depth > 64:
        return False
    if value is None or isinstance(value, (str, bool)):
        return True
    if isinstance(value, (int, float)):
        return True
    if type(value) is list:
        return all(_json_data(item, depth + 1) for item in value)
    if isinstance(value, dict):
        return all(isinstance(key, str) and _json_data(item, depth + 1) for key, item in value.items())
    return False

def _checkpoint_ns(value):
    """A subgraph namespace: None for none or "", else a non-blank, well-formed str (sent as its plain value)."""
    if value is None or value == "":
        return None
    if not isinstance(value, str) or not value.strip():
        raise ValueError("checkpoint_ns must be a subgraph namespace: a non-blank string, or empty for none.")
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        raise ValueError("checkpoint_ns must be well-formed Unicode.") from None
    return str.__str__(value)
_THREAD_STATE_KEYS = ("values", "next", "checkpoint", "metadata", "created_at", "parent_checkpoint", "tasks", "interrupts",
                      "threadId", "runId", "state", "subgraphs", "subgraphsUnavailable", "native")
_HISTORY_ITEM_KEYS = ("runId", "threadId", "checkpoint", "metadata")

def _thread_select(select, name):
    """A select of ThreadState field names as a tuple; None is no filter. An unknown name is refused by name."""
    if select is None:
        return None
    known = _THREAD_STATE_KEYS + _HISTORY_ITEM_KEYS
    if not isinstance(select, (list, tuple)) or not select or any(not isinstance(field, str) for field in select):
        raise ValueError(f"{name} select is a non-empty list of field names: " + ", ".join(dict.fromkeys(known)) + ", or values.<key>.")
    unknown = [field for field in select if field not in known and not (field.startswith("values.") and len(field) > len("values."))]
    if unknown:
        raise ValueError(f"{name} select does not know the field {unknown[0]!r}; use " + ", ".join(dict.fromkeys(known)) + ", or values.<key>.")
    return tuple(dict.fromkeys(select))

def _pick_selected(source, select):
    """The selected keys of a dict that it has, in the list's order; values.<key> keeps that one key of source["values"]
    (an absent key leaves values empty) and values keeps them all."""
    picked = {}
    held = source.get("values") if isinstance(source, dict) else None
    for key in select:
        if key in source:
            picked[key] = source[key]
        elif key.startswith("values.") and isinstance(held, dict) and "values" not in select:
            picked.setdefault("values", {})
            if key[len("values."):] in held:
                picked["values"][key[len("values."):]] = held[key[len("values."):]]
    return picked

_LANGGRAPH_KEY = "langgraph:id:"

def _text(value):
    return value if isinstance(value, str) and value else None

def _langgraph_interrupts(output):
    """LangGraph's interrupts of a run's waiting output, each {value, id?}: one per waiting item (a wait with pending children,
    per child); a bridged LangGraph interrupt ({kind: "interrupt", value}) is unwrapped to its value, and a list of parallel
    interrupts [{id, value}] is split into one entry each with the interrupt's own id."""
    waiting = output.get("waiting") if isinstance(output, dict) else None
    items = waiting if isinstance(waiting, list) else [] if waiting is None else [waiting]
    found = []
    def known(ident):
        ident = _text(ident)
        return {} if ident is None else {"id": ident}
    for item in items:
        pending = item.get("pending") if isinstance(item, dict) else None
        if isinstance(pending, list):
            found.extend({"value": child, **known(child.get("id") or child.get("resumeKey") if isinstance(child, dict) else None)} for child in pending)
        elif isinstance(item, dict) and item.get("kind") == "interrupt" and "value" in item:
            held = item["value"]
            if isinstance(held, list) and held and all(isinstance(entry, dict) and isinstance(entry.get("id"), str) and "value" in entry for entry in held):
                found.extend({"value": entry["value"], **known(entry["id"])} for entry in held)
            else:
                found.append({"value": held})
        elif isinstance(item, dict):
            ident = item.get("id") or item.get("resumeKey") or (item.get("approvalId") if item.get("kind") == "approval" else None)
            found.append({"value": item, **known(ident)})
        else:
            found.append({"value": item})
    return found

def _checkpoint_ref(thread_id, checkpoint_id, checkpoint_ns=""):
    """LangGraph's checkpoint reference of a checkpoint id, None for a blank one; checkpoint_map is {} as in the JavaScript client."""
    if not isinstance(checkpoint_id, str) or not checkpoint_id:
        return None
    ns = checkpoint_ns if isinstance(checkpoint_ns, str) else ""
    return {"thread_id": thread_id, "checkpoint_ns": ns, "checkpoint_id": checkpoint_id, "checkpoint_map": {}}

def _history_state(item, older, thread_id):
    """One item of LangGraph's thread history, a ThreadState, from a history item: a copy of its native view where it has one,
    else built from the checkpoint (tasks and interrupts are empty lists: a checkpoint of this server records neither)."""
    native = item.get("native") if isinstance(item, dict) else None
    if isinstance(native, dict):
        return dict(native)
    item = item if isinstance(item, dict) else {}
    checkpoint = item.get("checkpoint") if isinstance(item.get("checkpoint"), dict) else {}
    thread = item.get("threadId") if isinstance(item.get("threadId"), str) and item.get("threadId") else thread_id
    checkpoint_ns = item.get("checkpointNs") if isinstance(item.get("checkpointNs"), str) else (
        checkpoint.get("checkpointNs") if isinstance(checkpoint.get("checkpointNs"), str) else ""
    )
    older_cp = older.get("checkpoint") if isinstance(older, dict) and isinstance(older.get("checkpoint"), dict) else {}
    older_ns = older.get("checkpointNs") if isinstance(older, dict) and isinstance(older.get("checkpointNs"), str) else (
        older_cp.get("checkpointNs") if isinstance(older_cp.get("checkpointNs"), str) else checkpoint_ns
    )
    created = checkpoint.get("createdAt")
    return {"values": checkpoint.get("state") or {}, "next": checkpoint.get("nextNodeIds") if isinstance(checkpoint.get("nextNodeIds"), list) else [],
            "tasks": [], "interrupts": [], "created_at": created if isinstance(created, str) and created else None,
            "checkpoint": _checkpoint_ref(thread, checkpoint.get("id"), checkpoint_ns),
            "parent_checkpoint": _checkpoint_ref(thread, older_cp.get("id"), older_ns),
            "metadata": item["metadata"] if isinstance(item.get("metadata"), dict) else {}}

def _langgraph_state(state):
    """A thread state with LangGraph's keys added beside the server's; a key the server sent is kept as sent."""
    if not isinstance(state, dict):
        return state
    run = state.get("state") if isinstance(state.get("state"), dict) else {}
    checkpoint_id = run.get("checkpointId")
    parent = run.get("parentCheckpointId", state.get("parentCheckpointId"))
    checkpoint_ns = run.get("checkpointNs") if isinstance(run.get("checkpointNs"), str) else (
        state.get("checkpointNs") if isinstance(state.get("checkpointNs"), str) else ""
    )
    added = {
        "values": run["values"] if isinstance(run.get("values"), dict) else {},
        "next": run["next"] if isinstance(run.get("next"), list) else [],
        "checkpoint": _checkpoint_ref(state.get("threadId"), checkpoint_id, checkpoint_ns),
        "parent_checkpoint": _checkpoint_ref(state.get("threadId"), parent, checkpoint_ns) if isinstance(parent, str) else None,
        "created_at": next((value for value in (run.get("createdAt"), state.get("createdAt")) if isinstance(value, str)), None),
        "metadata": {}, "tasks": [], "interrupts": _langgraph_interrupts(run.get("output")),
    }
    # A state read that carries the LangGraph state view (native, or langgraph) answers these five from it.
    view = state.get("native") if isinstance(state.get("native"), dict) else state.get("langgraph")
    if isinstance(view, dict):
        added.update({key: view[key] for key in ("checkpoint", "parent_checkpoint", "created_at", "metadata", "tasks") if key in view})
        # Its interrupts, where it has them, are the entries: LangGraph's own {value, id}, one per interrupt.
        native = [entry for entry in view["interrupts"] if isinstance(entry, dict) and "value" in entry] if isinstance(view.get("interrupts"), list) else []
        if native:
            added["interrupts"] = [{"value": entry["value"], **({"id": entry["id"]} if _text(entry.get("id")) else {})} for entry in native]
    return {**state, **{key: value for key, value in added.items() if key not in state}}

def _history_before(before, checkpoint_ns=None):
    """before as (checkpoint_id, checkpoint_ns): a str, or a config or checkpoint object holding the id
    (and optional checkpoint_ns, which must agree with checkpoint_ns when both are given)."""
    if before is None or isinstance(before, str):
        return before, checkpoint_ns
    message = ("threads.get_history before is a checkpoint id, or an object with a nonblank checkpoint_id or checkpointId "
               "(directly, or under configurable).")
    if not isinstance(before, dict):
        raise ValueError(message)
    holder = before.get("configurable", before) if "configurable" in before else before
    if not isinstance(holder, dict):
        raise ValueError(message)
    ids = [holder[key] for key in ("checkpoint_id", "checkpointId") if key in holder]
    if not ids or any(not isinstance(value, str) or not value.strip() for value in ids) or len(set(ids)) > 1:
        raise ValueError(message)
    resolved_ns = checkpoint_ns
    if "checkpoint_ns" in holder:
        raw_ns = holder["checkpoint_ns"]
        if not isinstance(raw_ns, str):
            raise ValueError(message)
        before_ns = _checkpoint_ns(raw_ns)
        if checkpoint_ns is not None and before_ns != checkpoint_ns:
            raise ValueError("threads.get_history before checkpoint_ns does not match checkpoint checkpoint_ns.")
        if checkpoint_ns is None and before_ns is not None:
            resolved_ns = before_ns
    return str.__str__(ids[0]), resolved_ns

def _history_checkpoint(checkpoint):
    """A history checkpoint selector as (id, namespace): a non-blank str, or a dict with checkpoint_id, checkpoint_ns or both."""
    message = "threads.get_history checkpoint must be a non-blank id, or a dict with a non-blank checkpoint_id, a checkpoint_ns subgraph namespace, or both."
    if isinstance(checkpoint, str):
        if not checkpoint.strip():
            raise ValueError(message)
        return str.__str__(checkpoint), None
    if not isinstance(checkpoint, dict):
        raise TypeError(message)
    if set(checkpoint) - {"checkpoint_id", "checkpoint_ns"}:
        raise ValueError(message)
    checkpoint_ns = _checkpoint_ns(checkpoint.get("checkpoint_ns"))
    checkpoint_id = checkpoint.get("checkpoint_id")
    if checkpoint_id is None and checkpoint_ns is not None:
        return None, checkpoint_ns
    if not isinstance(checkpoint_id, str) or not checkpoint_id.strip():
        raise ValueError(message)
    return str.__str__(checkpoint_id), checkpoint_ns

def _key(key): return {} if key is None else {"idempotency-key": key}
def _run_headers(background, key=None): return {**({"prefer": "respond-async"} if background else {}), **_key(key)}
def _start_headers(background, key=None):
    """A run start's headers: respond-async for a background answer, else respond-early, so the server sends the 200 head
    as soon as the run exists (its ids, for on_run_created) and the body when it stops. A server that does not know the
    token answers once, when the run stops, as before."""
    return {"prefer": "respond-async" if background else "respond-early", **_key(key)}
def _with_respond_early(headers):
    """The headers with respond-early added to the Prefer tokens a caller sent: comma-joined, each token once."""
    given = {k: v for k, v in (headers or {}).items()}
    key = next((k for k in given if k.lower() == "prefer"), "prefer")
    tokens = [t.strip() for t in str(given.pop(key, "") or "").split(",") if t.strip()]
    if not any(t.lower() == "respond-early" for t in tokens):
        tokens.append("respond-early")
    return {**given, "prefer": ", ".join(tokens)}
def _asks_early(headers):
    value = next((v for k, v in (headers or {}).items() if k.lower() == "prefer"), None)
    return isinstance(value, str) and any(token.strip().lower() == "respond-early" for token in value.split(","))
def _untimed(response):
    """Removes the socket timeout from the connection a response is read on; a response whose socket is not reachable keeps its timeout."""
    try:
        response.fp.raw._sock.settimeout(None)
    except AttributeError:
        pass
def _early_failure_status(status):
    """The status a run start failure stands for: its own, when it is an error status, else 500."""
    return status if type(status) is int and 400 <= status <= 599 else 500
def _runs_path(thread_id): return "/studio/v1/runs" if thread_id is None else f"/studio/v1/threads/{_id(thread_id)}/runs"

def _with_strategy(client, body, strategy):
    """The run body with multitaskStrategy set, checked before any request; None leaves the body as given."""
    if strategy is None:
        return body
    if not isinstance(strategy, str) or strategy not in _STRATEGIES:
        raise client._error(None, "invalid_request", "multitask_strategy is one of " + ", ".join(_STRATEGIES) + ".")
    if not isinstance(body, dict):
        raise client._error(None, "invalid_request", "A run body is a JSON object.")
    if "multitaskStrategy" in body:
        raise client._error(None, "invalid_request", "Set multitaskStrategy in the body or as multitask_strategy, not both.")
    return {**body, "multitaskStrategy": strategy}

# The server's own rules for a run's webhook, where they are cheap and certain here; the server judges the rest.
_ENDPOINT_ID = re.compile(r"whep_[0-9A-HJKMNP-TV-Z]{26}")
_ADDRESS = re.compile("https://[^\t\n\v\f\r    -     　﻿@#\ud800-\udfff]+")
_CONTEXT_KEY = re.compile(r"[A-Za-z0-9_.-]{1,64}")

def _context_value(value):
    if isinstance(value, str): return len(value) <= 256 and not re.search("[\ud800-\udfff]", value)
    return value is None or isinstance(value, (bool, int)) or isinstance(value, float) and math.isfinite(value)

def _with_webhook(client, body, webhook, context):
    """The run body with webhook and webhookContext set, checked before any request; None leaves a field as given."""
    if webhook is None and context is None:
        return body
    if webhook is not None and not (isinstance(webhook, str) and (_ENDPOINT_ID.fullmatch(webhook) or len(webhook) <= 2048 and _ADDRESS.fullmatch(webhook))):
        raise client._error(None, "invalid_request", "webhook is a webhook endpoint id (whep_...) or an https URL of at most 2048 characters, without spaces, credentials or a fragment.")
    if context is not None and not (isinstance(context, dict) and len(context) <= 16 and all(isinstance(k, str) and _CONTEXT_KEY.fullmatch(k) and _context_value(v) for k, v in context.items())):
        raise client._error(None, "invalid_request", "webhook_context is a dict of at most 16 keys of 1 to 64 letters, digits, _, . or -; each value is text of at most 256 characters, a finite number, True, False or None.")
    if not isinstance(body, dict):
        raise client._error(None, "invalid_request", "A run body is a JSON object.")
    fields = {key: value for key, value in (("webhook", webhook), ("webhookContext", None if context is None else dict(context))) if value is not None}
    for key, keyword in (("webhook", "webhook"), ("webhookContext", "webhook_context")):
        if key in fields and key in body:
            raise client._error(None, "invalid_request", f"Set {key} in the body or as the {keyword} keyword, not both.")
    return {**body, **fields}

def _breakpoint_nodes(value, name):
    if value is None:
        return []
    if not isinstance(value, list) or not all(isinstance(node, str) and node for node in value):
        raise ValueError(f"{name} must be a list of non-empty strings.")
    return list(value)

def _with_breakpoints(body, before, after):
    """Copy the run body with only the supplied sides; never replace a side already present."""
    if before is None and after is None:
        return body
    if not isinstance(body, dict):
        raise ValueError("A run body is a JSON object.")
    existing = body["breakpoints"] if "breakpoints" in body else {}
    if not isinstance(existing, dict):
        raise ValueError("breakpoints must be a JSON object when interrupt_before or interrupt_after is supplied.")
    fields = {}
    for side, value in (("before", before), ("after", after)):
        if value is not None:
            if side in existing:
                raise ValueError(f"Set breakpoints.{side} in the body or as interrupt_{side}, not both.")
            fields[side] = _breakpoint_nodes(value, "interrupt_" + side)
    return {**body, "breakpoints": {**existing, **fields}}

def _thread_resume(client, body, thread_id, command, keywords):
    """The command= checked before any request: a Mapping read once, item by item, not by attribute. Returns (resume, None)
    for a resume alone, which answers the waiting interrupts, or (None, command) for one with update or goto, which goes in
    the thread's run request. A resume, update or goto that is None is refused, as the server refuses it (a command=None is no
    command at all, as in LangGraph, and does not reach here); update is a mapping or a sequence of (key, value) pairs."""
    if not isinstance(command, Mapping):
        raise client._error(None, "invalid_request", "command is a mapping such as {\"resume\": value}.")
    fields = dict(command)
    if "graph" in fields:
        raise client._error(None, "invalid_request", "command.graph is not sent by a client: Command.PARENT is returned by a node inside a graph to reach its parent graph.")
    unknown = [str(key) for key in fields if key not in ("resume", "update", "goto")]
    if unknown:
        raise client._error(None, "invalid_request", "command takes resume, update and goto; unknown: " + ", ".join(unknown) + ".")
    for name, hint in (("resume", "LangGraph's resume is a value, so give the answer, or leave resume out"),
                       ("update", "leave it out, or give the state channels (a mapping or (channel, value) pairs)"),
                       ("goto", "leave it out, or name a node, a Send {\"node\", \"input\"}, or a non-empty list of them")):
        if name in fields and fields[name] is None:
            raise client._error(None, "invalid_request", f"command.{name} is None: {hint}.")
    update, goto = fields.get("update"), fields.get("goto")
    steers = update is not None or goto is not None
    if "resume" not in fields and not steers:
        raise client._error(None, "invalid_request", "command needs resume, update or goto: resume answers the thread's waiting interrupt.")
    if body is not None and not isinstance(body, dict):
        raise client._error(None, "invalid_request", "A run body is a JSON object.")
    body = body or {}
    if "input" in body and body["input"] is not None:
        raise client._error(None, "invalid_request", "Send input or command, not both: a command resumes the thread's waiting run.")
    other = [str(key) for key in body if key != "input"] + [name for name, value in keywords if value is not None]
    if other:
        raise client._error(None, "invalid_request", "command resumes the thread's waiting run, so these run fields do not apply: " + ", ".join(other) + ".")
    if not isinstance(thread_id, str) or not thread_id:
        raise client._error(None, "invalid_request", "command needs a thread id (thread_id=): it resumes that thread's waiting run.")
    if not steers:
        return fields["resume"], None
    sent = {} if "resume" not in fields else {"resume": fields["resume"]}
    if update is not None:
        sent["update"] = _update(client, update)
    if goto is not None:
        sent["goto"] = _goto(client, goto)
    # LangGraph writes an update only when it is non-empty: beside a resume or a goto an empty one is a no-op, sent as given;
    # alone it is no command at all.
    if "update" in sent and not sent["update"] and "resume" not in sent and "goto" not in sent:
        raise client._error(None, "invalid_request", "command.update is empty, which changes nothing: leave it out, give (channel, value) pairs or a mapping of channels, or add a resume or a goto.")
    return None, sent

def _update(client, update):
    """LangGraph's update as sent: a mapping of state channels, or a sequence of (key, value) pairs, sent as a list of
    [key, value] pairs. An empty one changes nothing: _thread_resume sends it beside a resume or a goto and refuses it alone."""
    if isinstance(update, Mapping):
        return dict(update)
    if isinstance(update, (list, tuple)):
        pairs = []
        for pair in update:
            if not isinstance(pair, (list, tuple)) or len(pair) != 2:
                raise client._error(None, "invalid_request", "command.update pairs are (channel, value), two items each.")
            if not isinstance(pair[0], str) or not pair[0]:
                raise client._error(None, "invalid_request", "command.update pairs name a channel with a non-empty string.")
            pairs.append([pair[0], pair[1]])
        return pairs
    raise client._error(None, "invalid_request", "command.update is a mapping of state channels and their values, or a list of (channel, value) pairs.")

def _goto(client, goto):
    """LangGraph's goto as sent: a node name, a Send as {"node", "input"} (LangGraph's Send too), or a non-empty list of them."""
    def target(item):
        if isinstance(item, str) and item.strip():
            return item
        if isinstance(item, Mapping):
            fields = dict(item)
            if set(fields) == {"node", "input"} and isinstance(fields["node"], str) and fields["node"].strip():
                return {"node": fields["node"], "input": fields["input"]}
        elif type(item).__name__ == "Send" and isinstance(getattr(item, "node", None), str) and hasattr(item, "arg"):
            return {"node": item.node, "input": item.arg}
        raise client._error(None, "invalid_request", "command.goto is a node name, a Send {\"node\", \"input\"}, or a non-empty list of them.")
    if isinstance(goto, (list, tuple)):
        if not goto:
            raise client._error(None, "invalid_request", "command.goto is a node name, a Send {\"node\", \"input\"}, or a non-empty list of them.")
        return [target(item) for item in goto]
    return target(goto)


def _with_after_seconds(body, seconds):
    """The run body with afterSeconds set, checked before any request; None leaves the body as given."""
    if seconds is None:
        return body
    if type(seconds) is not int or seconds < 0:
        raise ValueError("after_seconds is a whole number of seconds from 0; 0 starts the run now.")
    if not isinstance(body, dict):
        raise ValueError("A run body is a JSON object.")
    if "afterSeconds" in body:
        raise ValueError("Set afterSeconds in the body or as after_seconds, not both.")
    return {**body, "afterSeconds": seconds}

# LangGraph's run keywords that are sent as one body field each: the keyword, its body field and its allowed values.
_RUN_CHOICES = (("if_not_exists", "ifNotExists", ("create", "reject")),
                ("on_disconnect", "onDisconnect", ("cancel", "continue")),
                ("durability", "durability", ("sync", "exit", "async")))

def _run_id_of_location(location):
    """The run id in a start's Content-Location (/studio/v1/runs/{id}); None for any other value."""
    match = re.fullmatch(r"/studio/v1/runs/([^/?#]+)", location) if isinstance(location, str) else None
    try:
        return (unquote(match.group(1), errors="strict") if match else None) or None
    except UnicodeDecodeError:
        return None

def _with_choices(client, body, thread_id, values):
    """The run body with each keyword that is not None set as its camelCase field, checked before any request."""
    fields = {}
    for (keyword, field, allowed), value in zip(_RUN_CHOICES, values):
        if value is None:
            continue
        if not isinstance(value, str) or value not in allowed:
            raise client._error(None, "invalid_request", f"{keyword} is {allowed[0]} or {allowed[1]}{''.join(', or ' + extra for extra in allowed[2:])}.")
        if keyword == "if_not_exists" and (not isinstance(thread_id, str) or not thread_id):
            raise client._error(None, "invalid_request", "if_not_exists needs a thread id (thread_id=): it applies to thread runs only.")
        if not isinstance(body, dict):
            raise client._error(None, "invalid_request", "A run body is a JSON object.")
        if field in body:
            raise client._error(None, "invalid_request", f"Set {field} in the body or as {keyword}, not both.")
        fields[field] = value
    return {**body, **fields} if fields else body

# langgraph-sdk's run keywords that are not Omega run fields: the ones that are accepted, and why the rest are refused.
_LG_RUN_KEYWORDS = frozenset(("input", "metadata", "config", "context", "checkpoint", "checkpoint_id", "checkpoint_during", "stream_mode",
                              "stream_subgraphs", "stream_resumable", "feedback_keys", "on_completion", "langsmith_tracing",
                              "strict_resume", "version", "params", "headers", "raise_error"))
_LG_UNSUPPORTED = {
    "langsmith_tracing": "langsmith_tracing is not supported: this server sends no LangSmith traces.",
    "strict_resume": "strict_resume is not supported: command.resume answers the thread's waiting interrupts by their ids.",
    "version": "version is not supported: pin an assistant's version with the preset {\"id\": ..., \"version\": n} in a run body.",
    "params": "params is not supported on a run start: the run routes take no extra query parameters.",
}
_LG_NOT_YET = {
    "config": "config is not supported by this server yet: a run takes input, metadata and the run fields, not a LangGraph config. "
              "Save a configuration in an assistant (assistants.create or create_version) and run it by its assistant_id.",
    "context": "context is not supported by this server yet: a run takes no per-run context. "
               "Save it in an assistant's config (assistants.create or create_version) and run that assistant by its assistant_id.",
    "checkpoint": "checkpoint is not supported by this server yet: a run starts from its thread's latest state. "
                  "Use threads.update_state to change that state, or runs.fork to continue from one of a run's checkpoints.",
    "checkpoint_id": "checkpoint_id is not supported by this server yet: a run starts from its thread's latest state. "
                     "Use threads.update_state to change that state, or runs.fork to continue from one of a run's checkpoints.",
}
# The status names LangGraph uses, as this server names them; a list filter accepts either.
_STATUS_ALIASES = {"success": "succeeded", "error": "failed", "pending": "queued"}
_STATUS_REFUSAL = ("status is one run status or a non-empty array of distinct run statuses: " + ", ".join(_RUN_STATUSES[:-1])
                   + " or " + _RUN_STATUSES[-1] + " (LangGraph's success, error and pending are accepted for succeeded, failed and queued).")
_STATUS_TIMEOUT_REFUSAL = "status timeout has no equivalent: this server has no timed-out run status. Use failed, or cancelled."
_SELECT_FIELDS = ("run_id", "thread_id", "assistant_id", "created_at", "updated_at", "status", "metadata")

def _extra_headers(client, headers):
    """The headers= a LangGraph call carries, checked before any request; None is no headers."""
    if headers is None:
        return {}
    if not isinstance(headers, Mapping) or not all(isinstance(k, str) and isinstance(v, str) for k, v in headers.items()):
        raise client._error(None, "invalid_request", "headers is a mapping of header names to text values.")
    return dict(headers)

def _with_params(client, path, params):
    """The path with the params= a LangGraph call carries added to its query; the server judges the names."""
    if params is None:
        return path
    if not isinstance(params, Mapping) or not all(isinstance(k, str) and isinstance(v, (str, int, float, bool)) for k, v in params.items()):
        raise client._error(None, "invalid_request", "params is a mapping of query names to text, number or boolean values.")
    added = _query(dict(params))[1:]
    return path + ("&" if "?" in path else "?") + added if added else path

# The shape of an interrupt id: a 32-hex LangGraph id, or a listed id `<run>:wait:...` / `<run>:approval:...` whose run is this
# thread's run, a UUID, or a server run id `<prefix>_<uuid>` (createId in packages/core/src/id.ts; native runs are `workflow_run_<uuid>`).
# Any other colon-bearing string is not an id: a hyphenated or digit-first prefix (`workflow-run-<uuid>`, `1run_<uuid>`) is not id-shaped,
# and Studio thread run ids do not use such prefixes.
_HEX_ID = re.compile(r"[0-9a-f]{32}")
_LISTED_ID = re.compile(r"(.+?):(?:wait|approval):.+", re.DOTALL)
_RUN_ID = re.compile(r"(?:[a-z][a-z0-9_]*_)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", re.IGNORECASE)


def _interrupt_id_shaped(key, run_id):
    if _HEX_ID.fullmatch(key):
        return True
    listed = _LISTED_ID.fullmatch(key)
    return listed is not None and (listed.group(1) == run_id or _RUN_ID.fullmatch(listed.group(1)) is not None)


class _Runs:
    def __init__(self, client):
        self._c = client
        self.feedback = _RunFeedback(client)
    def _created_hook(self, on_run_created):
        if on_run_created is not None and not callable(on_run_created):
            raise self._c._error(None, "invalid_request", "on_run_created is a callable that takes {\"run_id\": ..., \"thread_id\": ...}.")
        if inspect.iscoroutinefunction(on_run_created):
            raise self._c._error(None, "invalid_request", "on_run_created is a plain callable here: this client would not run an async def, "
                                 "so the callback would not run. Use omega_client.aio, which awaits it, or pass a plain function.")
        return on_run_created
    def _notify(self, on_run_created, run_id, thread_id):
        """LangGraph's run-created callback: the run's id and its thread's id (None for a stateless run). An error it
        raises, or an awaitable it returns (which nothing would run), becomes callback_failed with the run's ids."""
        try:
            result = on_run_created({"run_id": run_id, "thread_id": thread_id})
            if inspect.isawaitable(result):
                if inspect.iscoroutine(result):
                    result.close()
                raise TypeError("on_run_created returned an awaitable, which this client does not run. Use omega_client.aio or a plain function.")
        except Exception as error:
            failure = self._c._error(None, "callback_failed", f"The on_run_created callback failed ({error}), but run {run_id} started and goes on. "
                                     "Read it with runs.get, join it with runs.join, or stop it with runs.cancel, using the run_id of this error.")
            failure.run_id, failure.thread_id = run_id, thread_id
            raise failure from error
    def _announce(self, on_run_created, run):
        if on_run_created is not None:
            thread_id = run.get("threadId") if isinstance(run, dict) else None
            self._notify(on_run_created, run.get("id") if isinstance(run, dict) else None, thread_id if isinstance(thread_id, str) and thread_id else None)
    def _refuse(self, message): return self._c._error(None, "invalid_request", message)
    def _get(self, path, headers):
        return self._c.request("GET", path, headers=headers) if headers else self._c.request("GET", path)
    def _run_ref(self, first, second, thread_id):
        """The run id of get(run_id), get(thread_id, run_id) or get(thread_id=..., run_id=...), and the thread id given (None for the run id alone)."""
        if thread_id is not _MISSING and (not isinstance(thread_id, str) or not thread_id):
            raise self._refuse("thread_id is a non-empty string.")
        if second is not _MISSING:
            if thread_id is not _MISSING:
                raise self._refuse("Pass the thread id once: positionally or as thread_id.")
            if not isinstance(first, str) or not first:
                raise self._refuse("thread_id is a non-empty string.")
            return second, first
        if first is _MISSING:
            raise TypeError("a run id is required: runs.<method>(run_id) or runs.<method>(thread_id, run_id)")
        return first, None if thread_id is _MISSING else thread_id
    def _on_thread(self, run, thread, run_id):
        """The run a thread-form call names must be on that thread, as in the JavaScript client."""
        if thread is not None and (not isinstance(run, dict) or run.get("threadId") != thread):
            raise self._c._error(404, "run_not_found", f"Run {run_id} is not on thread {thread}.")
        return run
    def _read_on(self, run_id, thread, headers, params):
        """GET the run, and with a thread id check the run is on it."""
        run = self._get(_with_params(self._c, f"/studio/v1/runs/{_id(run_id)}", params), headers)
        return self._on_thread(run, thread, run_id)
    @staticmethod
    def _langgraph_run(run):
        """The run with LangGraph's names beside the server's own: run_id, thread_id, assistant_id, created_at and updated_at."""
        if not isinstance(run, dict):
            return run
        shown = dict(run)
        for name, source in (("run_id", "id"), ("thread_id", "threadId"), ("created_at", "createdAt"), ("updated_at", "updatedAt")):
            if source in run:
                shown[name] = run[source]
        preset = run.get("preset")
        if isinstance(preset, dict) and "id" in preset:
            shown["assistant_id"] = preset["id"]
        return shown
    def _plan(self, body, assistant_id, thread_id, command, lg, allowed):
        """A run call in either form, normalized and checked before any request.

        The Omega form is a body dict with thread_id=. The langgraph-sdk form is (thread_id, assistant_id, *, input=...): its
        first argument is a thread id or None and its keywords become body fields. The LangGraph form is used when
        assistant_id is given or no body is given.
        """
        unknown = sorted(set(lg) - allowed)
        if unknown:
            raise TypeError(f"got an unexpected keyword argument {unknown[0]!r}")
        for name, message in _LG_UNSUPPORTED.items():
            if lg.get(name) is not None:
                raise self._refuse(message)
        for name, message in _LG_NOT_YET.items():
            if lg.get(name) is not None and lg[name] != {}:
                raise self._refuse(message)
        lg_form = assistant_id is not _MISSING or body is _MISSING or (body is None and "input" in lg)
        if assistant_id is not _MISSING and (not isinstance(assistant_id, str) or not assistant_id):
            raise self._refuse("assistant_id is a non-empty string: an assistant id or an entry (graph) id.")
        if lg_form:
            if isinstance(body, str):
                if thread_id is not None:
                    raise self._refuse("Pass the thread id once: positionally or as thread_id.")
                thread_id = body
            elif body is not None and body is not _MISSING:
                raise self._refuse("With an assistant_id, the first argument is the thread id (a string) or None.")
            fields = {"input": lg.get("input")}
        else:
            fields = body

        def put(field, keyword, value):
            nonlocal fields
            if fields is None:
                fields = {}
            if not isinstance(fields, dict):
                raise self._refuse("A run body is a JSON object.")
            if field in fields:
                raise self._refuse(f"Set {field} in the body or as {keyword}, not both.")
            fields = {**fields, field: value}
        if not lg_form and lg.get("input") is not None:
            put("input", "input", lg["input"])
        if lg.get("metadata") is not None:
            put("metadata", "metadata", lg["metadata"])
        completion = lg.get("on_completion")
        if completion is not None:
            if not isinstance(completion, str) or completion not in ("delete", "keep"):
                raise self._refuse("on_completion is delete or keep.")
            if completion == "keep" and thread_id is not None:
                raise self._refuse("on_completion keep is for stateless runs: a run on a thread keeps its thread.")
            put("onCompletion", "on_completion", completion)
        raise_error = lg.get("raise_error", True)
        if not isinstance(raise_error, bool):
            raise self._refuse("raise_error is True or False.")
        return SimpleNamespace(body=fields, thread_id=thread_id, headers=_extra_headers(self._c, lg.get("headers")), lg_form=lg_form,
                               assistant=None if assistant_id is _MISSING else assistant_id, values=lg_form or "raise_error" in lg,
                               raise_error=raise_error)
    def _attach(self, body, assistant, headers):
        """The body with its assistant_id as a preset (when an assistant has that id) or else as the entry of that name."""
        if assistant is None:
            return body
        try:
            self._c.request("GET", f"/studio/v1/presets/{_id(assistant)}", headers=headers or None)
        except RemoteAgentError as error:
            if error.status != 404:
                raise
            return {**body, "entry": assistant}
        return {**body, "preset": {"id": assistant}}
    def _values(self, run, raise_error):
        """A finished run as LangGraph's wait returns it: the state values, or a failed or cancelled run's error. A run that
        reached its recursion limit says so, with the limit when the run records one, and the code recursion_limit."""
        status = run.get("status") if isinstance(run, dict) else None
        if status in ("failed", "cancelled"):
            limit = _recursion_limit(run) if status == "failed" else None
            if limit is not None:
                message = _recursion_message(limit)
                if raise_error:
                    raise self._c._error(None, "recursion_limit", message, {"runId": run.get("id"), "status": status})
                return {"__error__": {"error": "GraphRecursionError", "message": message}}
            message = f"Run {run.get('id')} {status}."
            if raise_error:
                raise self._c._error(None, "run_failed", "RunError: " + message, {"runId": run.get("id"), "status": status})
            return {"__error__": {"error": "RunError", "message": message}}
        return run.get("output") if isinstance(run, dict) else run
    def _body(self, body, strategy, webhook, context, before, after, after_seconds=None, thread_id=None, choices=(None, None, None)):
        body = _with_after_seconds(_with_breakpoints(body, before, after), after_seconds)
        body = _with_webhook(self._c, _with_strategy(self._c, body, strategy), webhook, context)
        return _with_choices(self._c, body, thread_id, choices)
    def _resume(self, body, thread_id, idempotency_key, command, keywords, background, extra=None):
        """Answer the thread's waiting interrupts with command's resume, or send a command with update or goto in the thread's
        run request; return the run that carries on. Nothing is retried."""
        resume, steer = _thread_resume(self._c, body, thread_id, command, keywords)
        if steer is not None:
            return self._c.request("POST", _runs_path(thread_id), {"command": steer}, {**(extra or {}), **_run_headers(background, idempotency_key)})
        listed = self._c.request("GET", "/studio/v1/interrupts" + _query({"status": "pending", "threadId": thread_id}), headers=extra or None)
        items = listed.get("interrupts") if isinstance(listed, dict) else None
        if not isinstance(items, list) or not all(isinstance(item, dict) and isinstance(item.get("id"), str) and isinstance(item.get("runId"), str) for item in items):
            raise self._c._error(None, "invalid_response", "The server returned an interrupt list without an interrupts array.")
        ids = list(dict.fromkeys(item["id"] for item in items))
        approvals = {item["id"] for item in items if item.get("kind") == "approval"}
        if not ids:
            raise self._c._error(None, "no_waiting_interrupt", f"command.resume cannot resume thread {thread_id}: this thread has no waiting interrupt to resume. "
                                 "A command resume is not deduplicated across retries: if an earlier call answered it, find the resumed run with runs.list(thread_id=...).")
        headers = {**(extra or {}), **_run_headers(background, idempotency_key)}
        # Without background the server answers a resolve once the resumed run settles: no client timeout, as for wait.
        send = self._c.request if background else self._c._waiting
        if len(ids) == 1:
            given = self._one_answer(ids[0], resume, self._langgraph_id(items[0]), items[0].get("runId"))
            body = self._approval(ids[0], given) if ids[0] in approvals else {"decision": "answer", "answer": given}
            answer = send("POST", f"/studio/v1/interrupts/{_id(ids[0])}/resolve", body, headers)
            run = answer.get("run") if isinstance(answer, dict) else None
            if not isinstance(run, dict) or not isinstance(run.get("id"), str):
                raise self._c._error(None, "invalid_response", "The server answered the resolve without the resumed run.")
            return run
        # LangGraph's form for several interrupts: a mapping of waiting interrupt ids to answers, some or all of them. A key is
        # the id the client handed out (the interrupts list id) or the LangGraph id the row carries (its key without the
        # `langgraph:id:` prefix). A key that names no interrupt waiting in this thread is refused before anything is sent: the
        # server resolves any open interrupt by id, including another thread's.
        if not isinstance(resume, Mapping) or not resume:
            raise self._c._error(None, "invalid_request", self._several(ids))
        resolutions = []
        for key, answer in dict(resume).items():
            interrupt_id = self._listed_id(items, ids, key)
            if interrupt_id not in ids:
                raise self._c._error(None, "invalid_interrupt_batch", f"command.resume names {key}, which is not a waiting interrupt of thread {thread_id} "
                                     f"(waiting: {', '.join(ids)}). Nothing was sent.")
            if any(item["interruptId"] == interrupt_id for item in resolutions):
                raise self._c._error(None, "invalid_request", f"command.resume answers interrupt {interrupt_id} more than once.")
            resolutions.append({"interruptId": interrupt_id, **(self._approval(interrupt_id, answer) if interrupt_id in approvals
                                                                  else {"decision": "answer", "answer": answer})})
        # The waiting interrupts' own order.
        resolutions.sort(key=lambda item: ids.index(item["interruptId"]))
        send("POST", "/studio/v1/interrupts/resolve", {"resolutions": resolutions}, headers)
        return self.get(items[0]["runId"])
    def _approval(self, interrupt_id, answer):
        """An approval takes a decision, not an answer: "approve" or "reject", True or False, or {decision | approved, reason?}."""
        def fail():
            return self._c._error(None, "invalid_request", f"Interrupt {interrupt_id} is an approval: command.resume answers it with "
                                  '"approve" or "reject", true or false, or { decision: "approve" | "reject", reason? }.')
        def decide(value):
            if value is True or (isinstance(value, str) and value == "approve"):
                return "approve"
            if value is False or (isinstance(value, str) and value == "reject"):
                return "reject"
            raise fail()
        if not isinstance(answer, Mapping):
            return {"decision": decide(answer)}
        # A reason is a string when it is present: a null one is refused, as the JS client refuses it.
        has_reason = "reason" in answer
        reason = answer["reason"] if has_reason else None
        if has_reason and not isinstance(reason, str):
            raise fail()
        decision = decide(answer["decision"] if "decision" in answer else answer.get("approved"))
        return {"decision": decision, **({"reason": reason} if has_reason else {})}
    @staticmethod
    def _langgraph_id(item):
        """The LangGraph id a bridged row carries: its key without the `langgraph:id:` prefix."""
        key = item.get("key")
        return key[len("langgraph:id:"):] if isinstance(key, str) and key.startswith("langgraph:id:") else None
    def _listed_id(self, items, ids, key):
        """The listed id a resume key names: the list id itself, or the LangGraph id of a bridged row. A key naming neither is returned unchanged, for the caller to refuse."""
        if key in ids:
            return key
        for item in items:
            if self._langgraph_id(item) == key:
                return item["id"]
        return key
    def _one_answer(self, interrupt_id, resume, langgraph_id=None, run_id=None):
        """LangGraph's id-keyed form also answers one interrupt: a mapping whose one key is its id (the listed id, or the LangGraph
        id of a bridged row) carries the answer. Any other answer is sent as given, but a mapping naming that id beside other keys
        answered interrupts that no longer wait."""
        if not isinstance(resume, Mapping):
            return resume
        answers = dict(resume)
        named = next((name for name in (interrupt_id, langgraph_id) if name is not None and name in answers), None)
        if named is None:
            # A mapping is an id map, as in LangGraph, only when every key is an interrupt id: when none names the waiting
            # interrupt it answers interrupts that no longer wait, and nothing is resolved. Any other mapping is the answer value.
            if not answers or not all(isinstance(key, str) and _interrupt_id_shaped(key, run_id) for key in answers):
                return answers
            raise self._c._error(None, "invalid_interrupt_batch", f"command.resume names {', '.join(str(key) for key in answers)}, which "
                                 f"{'is' if len(answers) == 1 else 'are'} not waiting; the one waiting interrupt of this thread is {interrupt_id}. Nothing was sent.")
        others = [str(key) for key in answers if key != named]
        if not others:
            return answers[named]
        raise self._c._error(None, "invalid_request", f"This thread has 1 waiting interrupt ({interrupt_id}): command.resume answers it by its id, "
                             f"but also names {', '.join(others)}, which are not waiting. Answer only {interrupt_id}.")
    @staticmethod
    def _several(ids):
        return (f"This thread has {len(ids)} waiting interrupts ({', '.join(ids)}): command.resume must be a mapping that answers "
                "at least one of them by its interrupt id.")
    def create(self, body=_MISSING, assistant_id=_MISSING, *, thread_id=None, idempotency_key=None, multitask_strategy=None, webhook=None,
               webhook_context=None, interrupt_before=None, interrupt_after=None, after_seconds=None,
               if_not_exists=None, on_disconnect=None, durability=None,
               command: Optional[Command] = None, on_run_created: Optional[Callable[[RunCreateMetadata], None]] = None, **langgraph) -> Run:
        """Starts a run in the background. multitask_strategy: what a busy thread does with it (reject, enqueue, interrupt or rollback).
        webhook: a webhook endpoint id or an https URL the run's result is sent to; webhook_context: a small dict sent with it.
        interrupt_before/interrupt_after: lists of top-level node ids to pause at; a side cannot also be set in body.breakpoints.
        after_seconds: a whole number of seconds from 0 before the run starts, sent as afterSeconds; the run is queued until
        then, and 0 starts it now. It cannot also be set in the body.
        if_not_exists: "create" or "reject", sent as ifNotExists; thread runs only, so it needs thread_id. "reject" (the
        server's default) answers 404 for an unknown thread; "create" creates the thread with that id together with the run.
        on_disconnect: "cancel" or "continue", sent as onDisconnect: whether the run is cancelled when its last follower
        leaves. durability: "sync" (each checkpoint saved as the run goes), "exit" (the run's checkpoints saved only
        when it stops) or "async" (saved in the background on a LangGraph bridge entry, as "sync" on any other), sent as durability. Each is sent only
        when not None, and refused before any request for any other value or when the body also sets its field.
        command: LangGraph's Command, with thread_id; it resumes the thread's run waiting at an interrupt. {"resume": value}
        answers the waiting interrupt (one, or several from a mapping keyed by interrupt id) and returns the resumed run.
        "update" (a mapping of state channels, or a list or tuple of (channel, value) pairs) and "goto" (a node
        name, a Send {"node", "input"} or LangGraph's Send, or a list of them) go with it, or alone, in the thread's run
        request: the server resumes the waiting run with them and returns the run that carries on. A native workflow takes
        update beside resume or goto (a goto adds its targets to the step that resumes the waiting node, and alone it runs
        them and the run waits again; an update alone is refused with 400); a LangGraph entry takes all three. A resume,
        update or goto of None is refused, as the server refuses it: leave the field out. An empty update beside a resume or a
        goto is sent as given and changes nothing, as in LangGraph. Refused before any request: graph, other keys, none of
        resume, update and goto, an empty update with neither a resume nor a goto, a non-None input, any other run field or keyword, and no
        thread_id. A resume alone is not deduplicated across retries: idempotency_key goes on the resolve request, but the
        list before it carries none, so a retry after the interrupt was answered raises no_waiting_interrupt; find the
        resumed run with runs.list(thread_id=...). A command with update or goto sends idempotency_key on its run request.
        A RemoteAgentError invalid_run whose details["retryable"] is true (status 409) means the waiting run changed after the
        server authorized the command: send the same command again.
        on_run_created: LangGraph's callback, called once with {"run_id": ..., "thread_id": ...} (None for a stateless run)
        as soon as the start answers, or with the resumed run. Anything not callable, and a coroutine function (this client
        would not run it; the asyncio client awaits one), is refused with invalid_request before any request. An error it
        raises ends the call with a RemoteAgentError, code callback_failed, with the original as __cause__ and the run that
        started in run_id and thread_id (None for a stateless run): the run goes on, and those ids read or stop it.

        The langgraph-sdk form works too: runs.create(thread_id, assistant_id, *, input=..., metadata=..., ...), with thread_id
        None for a stateless run. assistant_id names an assistant (sent as the preset) or else an entry (sent as the entry); this
        costs one GET of the assistant. Its keywords: input; metadata; on_completion ("delete" or "keep", stateless runs only,
        sent as onCompletion); durability ("sync", "exit" or "async", sent as given; "async" is a background save on a LangGraph bridge entry);
        headers (extra request headers; authorization stays the client's own). Accepted and without effect: stream_mode,
        stream_subgraphs, stream_resumable (a run's stream can always be rejoined), feedback_keys and checkpoint_during.
        Refused before any request: config, context, checkpoint and checkpoint_id (not supported by this server), and
        langsmith_tracing, strict_resume, version and params. An empty config or context is accepted.
        """
        created = self._created_hook(on_run_created)
        plan = self._plan(body, assistant_id, thread_id, command, langgraph, _LG_RUN_KEYWORDS - {"raise_error"})
        run = self._start(plan, idempotency_key, multitask_strategy, webhook, webhook_context, interrupt_before, interrupt_after,
                          after_seconds, (if_not_exists, on_disconnect, durability), command, True)
        self._announce(created, run)
        return self._langgraph_run(run) if plan.lg_form else run
    def _start(self, plan, idempotency_key, strategy, webhook, webhook_context, before, after, after_seconds, choices, command, background):
        """Start the planned run (or answer the waiting interrupt command= carries) and return its run view."""
        choices = tuple(choices)
        if command is not None:
            return self._resume(plan.body, plan.thread_id, idempotency_key, command,
                                self._keywords(strategy, webhook, webhook_context, before, after, after_seconds, choices), background, plan.headers)
        body = self._body(plan.body, strategy, webhook, webhook_context, before, after, after_seconds, plan.thread_id, choices)
        body = self._attach(body, plan.assistant, plan.headers)
        return self._c.request("POST", _runs_path(plan.thread_id), body, {**plan.headers, **_run_headers(background, idempotency_key)})
    @staticmethod
    def _keywords(strategy, webhook, context, before, after, after_seconds=None, choices=(None, None, None)):
        return (("multitask_strategy", strategy), ("webhook", webhook), ("webhook_context", context),
                ("interrupt_before", before), ("interrupt_after", after), ("after_seconds", after_seconds),
                *((keyword, value) for (keyword, _field, _allowed), value in zip(_RUN_CHOICES, choices)))
    def create_batch(self, runs, *, idempotency_key=None) -> List[Run]:
        """Start 1 to 100 stateless run bodies in one request; return runs in server order, without retries.

        Thread fields (threadId, thread_id, thread or ifNotExists) are refused even when null. Other body fields pass through.
        """
        if not isinstance(runs, (list, tuple)):
            raise TypeError("runs must be a list or tuple of run dictionaries.")
        if not 1 <= len(runs) <= 100:
            raise ValueError("runs must contain between 1 and 100 items.")
        for run in runs:
            if not isinstance(run, dict):
                raise TypeError("Each run body must be a dictionary.")
            if any(field in run for field in ("threadId", "thread_id", "thread", "ifNotExists")):
                raise ValueError("runs.create_batch accepts only stateless run bodies, without thread fields.")
        return self._c.request("POST", "/studio/v1/runs/batch", {"runs": runs}, _key(idempotency_key))["runs"]
    def wait(self, body=_MISSING, assistant_id=_MISSING, *, thread_id=None, idempotency_key=None, multitask_strategy=None, webhook=None,
             webhook_context=None, interrupt_before=None, interrupt_after=None, after_seconds=None,
             if_not_exists=None, on_disconnect=None, durability=None,
             command: Optional[Command] = None, on_run_created: Optional[Callable[[RunCreateMetadata], None]] = None, **langgraph) -> Run:
        """Starts a run and returns it once it has ended or stopped to wait. after_seconds, if_not_exists, on_disconnect,
        durability and command: as runs.create; the resumed run is returned once it has ended or stopped again.
        on_run_created: as runs.create, called as soon as the run is known: the start asks for an early head
        (Prefer: respond-early), so the server sends its response head (Content-Location with the run, Studio-Thread-Id
        with its thread) when the run starts, and it is called from the head while the run goes on, as LangGraph does,
        before wait returns. A server that does not know the token sends no such head and is read from the body, usually
        after the run has stopped; a start accepted queued is reported before the wait for it begins. A run that cannot
        be answered after the head raises the same RemoteAgentError as the status it stands for (503, 500).

        Called the Omega way (a body dict) it returns the run view. Called the langgraph-sdk way, runs.wait(thread_id,
        assistant_id, *, input=...), or with raise_error=, it returns the run's state values (the run's output), as LangGraph
        does: a failed or cancelled run raises RemoteAgentError (code run_failed), or with raise_error=False returns
        {"__error__": {"error": "RunError", "message": ...}}. The other keywords are runs.create's.
        """
        created = self._created_hook(on_run_created)
        plan = self._plan(body, assistant_id, thread_id, command, langgraph, _LG_RUN_KEYWORDS)
        choices = (if_not_exists, on_disconnect, durability)
        told = []
        if command is not None:
            run = self._start(plan, idempotency_key, multitask_strategy, webhook, webhook_context, interrupt_before, interrupt_after,
                              after_seconds, choices, command, False)
        else:
            choices = tuple(choices)
            sent = self._body(plan.body, multitask_strategy, webhook, webhook_context, interrupt_before, interrupt_after, after_seconds, plan.thread_id, choices)
            sent = self._attach(sent, plan.assistant, plan.headers)

            def on_head(headers):
                run_id = _run_id_of_location(headers.get("content-location"))
                if created is not None and run_id is not None:
                    told.append(run_id)
                    self._notify(created, run_id, headers.get("studio-thread-id") or None)
            run = self._c._waiting("POST", _runs_path(plan.thread_id), sent, {**plan.headers, **_key(idempotency_key)}, early=True, on_head=on_head if created is not None else None)
        if not told:
            self._announce(created, run)
        if run.get("status") in ("queued", "running"):
            run = self.join(run["id"], headers=plan.headers or None)
        return self._values(run, plan.raise_error) if plan.values else run
    def stream(self, body=_MISSING, assistant_id=_MISSING, *, thread_id=None, idempotency_key=None, multitask_strategy=None, webhook=None,
               webhook_context=None, interrupt_before=None, interrupt_after=None, after_seconds=None,
               if_not_exists=None, on_disconnect=None, durability=None,
               command: Optional[Command] = None, on_run_created: Optional[Callable[[RunCreateMetadata], None]] = None,
               **options) -> EventStream:
        """Starts a run in the background and streams it. after_seconds, if_not_exists, on_disconnect, durability and command:
        as runs.create; the resumed run is streamed.
        The stream options are checked before any request, so a bad one neither starts a run nor uses up an answer.
        stream_subgraphs / subgraphs: as join_stream (nested graph events are included by default).
        on_run_created: as runs.create, called when the run has started (a coroutine function is refused here, and awaited by the asyncio client).

        The run starts on the first read, as LangGraph's does: no request is sent until then, a server refusal to create the run
        raises from that read (a bad argument still raises at once), and a stream closed before it starts no run. ``stream.run`` is set once the run has started.

        The langgraph-sdk form runs.stream(thread_id, assistant_id, *, input=..., stream_mode=...) takes runs.create's keywords
        and LangGraph's defaults: stream_mode "values" and no nested graph events. frame_view="langgraph" gives LangGraph's
        framing, as join_stream describes."""
        created = self._created_hook(on_run_created)
        lg = {name: options.pop(name) for name in [name for name in options if name in _LG_RUN_KEYWORDS - {"stream_mode", "stream_subgraphs", "raise_error"}]}
        plan = self._plan(body, assistant_id, thread_id, command, lg, _LG_RUN_KEYWORDS)
        query, settings = self._stream_plan(langgraph=plan.lg_form, headers=plan.headers, **options)
        # The run starts on the first read, but its arguments are checked now: a bad one raises here, before any request.
        choices = (if_not_exists, on_disconnect, durability)
        keywords = self._keywords(multitask_strategy, webhook, webhook_context, interrupt_before, interrupt_after, after_seconds, choices)
        if command is not None:
            _thread_resume(self._c, plan.body, plan.thread_id, command, keywords)
        else:
            self._body(plan.body, multitask_strategy, webhook, webhook_context, interrupt_before, interrupt_after, after_seconds, plan.thread_id, choices)
        _key(idempotency_key)
        def start():
            run = self._start(plan, idempotency_key, multitask_strategy, webhook, webhook_context, interrupt_before, interrupt_after,
                              after_seconds, (if_not_exists, on_disconnect, durability), command, True)
            self._announce(created, run)
            return run, f"/studio/v1/runs/{_id(run['id'])}/stream" + query
        return EventStream(self._c, None, start=start, **settings)
    def _stream_plan(self, *, stream_mode=None, subgraphs=_MISSING, stream_subgraphs=_MISSING, last_event_id=None, langgraph=False,
                     headers=None, frame_view=None, **options):
        """The stream's query and EventStream settings, checked before any request.

        ``stream_subgraphs`` is LangGraph's name for ``subgraphs``. Unlike LangGraph (default False), nested graph
        events are included when neither name is given, except in the langgraph-sdk call form. Giving both names, or a
        non-bool stream_subgraphs, is refused. With no stream_mode, the langgraph-sdk form and frame_view="langgraph" stream "values".
        """
        if frame_view not in (None, "langgraph"):
            raise self._c._error(None, "invalid_request", "frame_view is langgraph, or None for the server's own frames.")
        if stream_subgraphs is not _MISSING:
            if subgraphs is not _MISSING:
                raise self._c._error(None, "invalid_request", "Pass stream_subgraphs or subgraphs, not both.")
            if not isinstance(stream_subgraphs, bool):
                raise self._c._error(None, "invalid_request", "stream_subgraphs is True or False.")
            subgraphs = stream_subgraphs
        elif subgraphs is _MISSING and langgraph:
            subgraphs = False
        modes = [stream_mode] if isinstance(stream_mode, str) else stream_mode or []
        for mode in modes:
            if mode in _UNSUPPORTED_STREAM_MODES:
                raise self._c._error(None, "invalid_request", f"stream_mode {mode!r} is not an Omega stream mode; use one of {', '.join(_STREAM_MODES)}.")
        if not modes and (langgraph or frame_view is not None):
            modes = ["values"]
        query = {"streamMode": ",".join(modes), **({"subgraphs": False} if subgraphs is False else {})} if modes else {}
        settings = {"last_event_id": last_event_id, "frame_view": frame_view, "headers": headers or None, "modes": modes, **options}
        _stream_settings(self._c, **{name: value for name, value in settings.items() if name not in ("last_event_id", "kind", "frame_view", "headers", "modes")})
        return _query(query), settings
    def join_stream(self, run_id=_MISSING, second=_MISSING, *, thread_id=_MISSING, stream_mode=None, subgraphs=_MISSING,
                    stream_subgraphs=_MISSING, last_event_id=None, cancel_on_disconnect=False, headers=None, params=None,
                    frame_view=None, **options) -> EventStream:
        """Reattaches to the run's events; with last_event_id, the stream resumes after that event.

        With stream_mode, ``stream_subgraphs=False`` (LangGraph's name; ``subgraphs=False`` works too) leaves out nested
        graphs' events. Default: they are included, where LangGraph's default is False. Pass one name, not both.

        The langgraph-sdk form join_stream(thread_id, run_id, *, stream_mode=...) streams "values" without nested graphs
        unless told otherwise. headers and params are sent with the request. cancel_on_disconnect=True is refused: this
        server does not cancel a run when a follower leaves (use on_disconnect on the run). frame_view="langgraph" gives
        LangGraph's framing: a first "metadata" part ({"run_id", "attempt"}), mode parts named as LangGraph names them
        ("messages-tuple" is "messages", a nested graph's parts end in "|" and its namespace), an "error" part for a failed
        run and a last "end" part, in place of studio.end. Parts the LangGraph stream has no counterpart for are left out.
        """
        run, thread = self._run_ref(run_id, second, thread_id)
        self._no_cancel_on_disconnect(cancel_on_disconnect)
        extra = _extra_headers(self._c, headers)
        query, settings = self._stream_plan(stream_mode=stream_mode, subgraphs=subgraphs, stream_subgraphs=stream_subgraphs,
                                            last_event_id=last_event_id, langgraph=thread is not None, headers=extra,
                                            frame_view=frame_view, **options)
        if thread is not None:
            self._read_on(run, thread, extra, params)
        return EventStream(self._c, _with_params(self._c, f"/studio/v1/runs/{_id(run)}/stream" + query, params), **settings)
    def _no_cancel_on_disconnect(self, value):
        if value is not False and value is not None:
            raise self._refuse("cancel_on_disconnect is not supported by this server yet: a run is not cancelled when a follower leaves. "
                               "Start the run with on_disconnect=\"cancel\" to have that.")
    def get(self, run_id=_MISSING, second=_MISSING, *, thread_id=_MISSING, headers=None, params=None) -> Run:
        """One run. The langgraph-sdk form runs.get(thread_id, run_id) works too: it refuses a run on another thread
        (404, run_not_found) and returns LangGraph's names (run_id, thread_id, assistant_id, created_at, updated_at) beside
        the server's own; the run id alone selects the run and returns the server's fields."""
        run, thread = self._run_ref(run_id, second, thread_id)
        found = self._read_on(run, thread, _extra_headers(self._c, headers), params)
        return found if thread is None else self._langgraph_run(found)
    def test_row(self, run_id: str, *, node_id: str, superstep: Optional[int] = None) -> DatasetRowPreview:
        """The row that keeping a step of the run as a test would write; nothing is stored. Without superstep, the node's newest step."""
        segment = self._c.datasets._segment(run_id, "run_id")
        if not isinstance(node_id, str) or node_id == "":
            raise self._c._error(None, "invalid_request", "node_id is a non-empty string: the step's node.")
        if superstep is not None and (type(superstep) is not int or not 0 <= superstep <= 9007199254740991):
            raise self._c._error(None, "invalid_request", "superstep is a whole number of at least 0.")
        return self._c.request("GET", f"/studio/v1/runs/{segment}/test-row" + _query({"nodeId": node_id, "superstep": superstep}))
    def delete(self, run_id=_MISSING, second=_MISSING, *, thread_id=_MISSING, idempotency_key: Optional[str] = None,
               headers=None, params=None) -> RunDeleted:
        """Delete one run without a body or retries; return the complete server response unchanged.
        The langgraph-sdk form runs.delete(thread_id, run_id) works too and first checks the run is on that thread
        (404, run_not_found otherwise); the run id alone selects the run."""
        run_id, thread = self._run_ref(run_id, second, thread_id)
        extra = _extra_headers(self._c, headers)
        if not isinstance(run_id, str) or not run_id:
            raise self._c._error(None, "invalid_request", "run_id is a non-empty string.")
        if run_id in (".", ".."):
            # URL parsing would turn a dot segment into another path; it is never a run id.
            raise self._c._error(None, "invalid_request", "run_id cannot be a dot segment.")
        if thread is not None:
            self._read_on(run_id, thread, extra, params)
        value, headers = self._c._exchange("DELETE", _with_params(self._c, f"/studio/v1/runs/{_id(run_id)}", params), headers={**extra, **_key(idempotency_key)})
        # The write receipt the server names in a header; left out when it names none.
        receipt_id = headers.get("studio-receipt-id")
        return {**value, "receiptId": receipt_id} if receipt_id and isinstance(value, dict) else value
    def _evaluation_path(self, run_id):
        if not isinstance(run_id, str) or not run_id:
            raise self._c._error(None, "invalid_request", "run_id is a non-empty string.")
        return f"/studio/v1/runs/{_id(run_id)}/evaluations"
    def evaluate(self, run_id: str, request: RunEvaluationRequest) -> RunEvaluation:
        """Score a terminal stored run without rerunning it; return the persisted 201 evaluation unchanged.

        A non-empty run id and a dictionary request are required before dispatch. Nothing is retried.
        """
        if not isinstance(request, dict):
            raise self._c._error(None, "invalid_request", "A run evaluation request is a JSON object.")
        return self._c.request("POST", self._evaluation_path(run_id), request)
    def evaluations(self, run_id: str) -> RunEvaluationList:
        """Read evaluation history unchanged, newest first (empty before the first evaluation); no retries."""
        return self._c.request("GET", self._evaluation_path(run_id))

    def _segment(self, value, name):
        if not isinstance(value, str) or not value:
            raise self._c._error(None, "invalid_request", f"{name} is a non-empty string.")
        if value in (".", ".."):
            # URL parsing would turn a dot segment into another path; it is not an id.
            raise self._c._error(None, "invalid_request", f"{name} cannot be a dot segment.")
        if _LONE_SURROGATE.search(value):
            raise self._c._error(None, "invalid_request", f"{name} must be well-formed Unicode.")
        return _id(value)
    def _memory_key(self, idempotency_key):
        if idempotency_key is not None and not isinstance(idempotency_key, str):
            raise self._c._error(None, "invalid_request", "idempotency_key must be a string.")
        return _key(idempotency_key)
    def get_memory(self, run_id: str) -> RunMemory:
        """Read the run's current memory (up to 200 records, newest first), or why the entry offers none; no retries."""
        return self._c.request("GET", f"/studio/v1/runs/{self._segment(run_id, 'run_id')}/memory")
    def create_memory(self, run_id: str, body: RunMemoryCreate, *, idempotency_key: Optional[str] = None) -> RunMemoryCreated:
        """Add a memory in a writable scope (default session), bound to the run's identity.

        body is a dictionary of content (1 to 10000 characters with some text), tags (at most 20 strings of at most
        64 characters) and scope (session, user, workspace, agent or org). Anything else raises RemoteAgentError
        (invalid_request) before any request. Nothing is retried.
        """
        segment = self._segment(run_id, "run_id")
        message = "A memory is a dictionary with content (1 to 10000 characters), up to 20 tags of at most 64 characters, and a scope."
        if not isinstance(body, dict) or any(k not in ("content", "tags", "scope") for k in body):
            raise self._c._error(None, "invalid_request", message)
        content, tags, scope = body.get("content"), body.get("tags"), body.get("scope")
        if not isinstance(content, str) or not content.strip(_JS_TRIMMED) or _units(content) > 10000:
            raise self._c._error(None, "invalid_request", message)
        if "tags" in body and (not isinstance(tags, list) or len(tags) > 20 or any(not isinstance(t, str) or _units(t) > 64 for t in tags)):
            raise self._c._error(None, "invalid_request", message)
        if "scope" in body and (not isinstance(scope, str) or scope not in ("session", "user", "workspace", "agent", "org")):
            raise self._c._error(None, "invalid_request", message)
        return self._c.request("POST", f"/studio/v1/runs/{segment}/memory", dict(body), self._memory_key(idempotency_key))
    def delete_memory(self, run_id: str, record_id: str, *, idempotency_key: Optional[str] = None) -> RunMemoryDeleted:
        """Delete one memory owned by the run's identity, without a body or retries."""
        segment, record = self._segment(run_id, "run_id"), self._segment(record_id, "record_id")
        return self._c.request("DELETE", f"/studio/v1/runs/{segment}/memory/{record}", headers=self._memory_key(idempotency_key))
    def drift(self, run_id: str) -> RunDrift:
        """Whether the run ran on its entry's current graph, which nodes changed, and which checkpoints can still be forked."""
        return self._c.request("GET", f"/studio/v1/runs/{self._segment(run_id, 'run_id')}/drift")
    def get_breakpoints(self, run_id) -> RunBreakpoints:
        """Read the run's breakpoint lists and whether they are live."""
        return self._c.request("GET", f"/studio/v1/runs/{_id(run_id)}/breakpoints")
    def set_breakpoints(self, run_id, *, before=None, after=None) -> RunBreakpoints:
        """Replace both breakpoint lists; an omitted side is cleared. Invalid lists raise ValueError before dispatch."""
        body = {"before": _breakpoint_nodes(before, "before"), "after": _breakpoint_nodes(after, "after")}
        return self._c.request("PUT", f"/studio/v1/runs/{_id(run_id)}/breakpoints", body)
    def list(self, langgraph_thread_id=_MISSING, /, *, thread_id=None, status: Optional[Union[types.RunStatus, Sequence[types.RunStatus]]] = None,
             limit: Optional[int] = None, offset: Optional[int] = None, trace_id: Optional[str] = None,
             select: Optional[Sequence[str]] = None, headers=None, params=None, project: Optional[str] = None,
             feedback: Optional[Dict[str, str]] = None, error_only: Optional[bool] = None, **unsupported) -> Union[RunList, List[RunListItem]]:
        """Return the server's page of runs, including its total and nextOffset.

        project keeps the runs recorded into one tracing project; feedback ({"key": ..., "value": ...}, value optional)
        keeps runs with feedback under that key (and text value); error_only=True is status "failed". These go to the
        server and are not used with thread_id. entry_id, since and before need every page: runs.iterate applies them.
        tags, metadata and any other keyword raise RemoteAgentError (invalid_request) naming them, before any request.

        trace_id keeps the runs of one trace (a non-empty string of at most 256 characters, counted in UTF-16 units as the server counts them); it filters
        the list across threads, so it is not used with thread_id.

        status is one run status, or a non-empty sequence (a list or tuple, say) of distinct run statuses to match any
        of them; a sequence is sent as one comma-separated ``status`` value in the given order. A bare string is one
        status, not a sequence of characters. An empty sequence, a duplicate, a member that is not a string, an unknown
        status and a set, mapping or iterator raise RemoteAgentError (invalid_request) before any request.

        With no options the server returns all runs in scope. With status, limit or offset,
        limit defaults to 10 (1 to 1000) and offset to 0 (a nonnegative safe integer).

        LangGraph's status names are accepted: success (succeeded), error (failed) and pending (queued). select (a list of
        run_id, thread_id, assistant_id, created_at, updated_at, status and metadata) returns each run with only those fields,
        under LangGraph's field names and this server's status names (succeeded, failed, queued), as the JavaScript client does;
        without it runs keep this server's fields.
        headers and params are sent with the request.

        The langgraph-sdk form runs.list(thread_id, ...), with the thread id positional, returns a list of runs as LangGraph
        does: each run has this server's fields beside LangGraph's names (run_id, thread_id, assistant_id, created_at,
        updated_at), or with select only the selected fields. The Omega form, with thread_id= or no thread, returns the page object.
        """
        _runs_filters.refuse_unknown(self._c._error, unsupported, False)
        filters = _runs_filters.server_query(self._c._error, project=project, feedback=feedback, error_only=error_only, status=status,
                                             thread_id=thread_id if langgraph_thread_id is _MISSING else langgraph_thread_id)
        if langgraph_thread_id is not _MISSING:
            if thread_id is not None:
                raise self._c._error(None, "invalid_request", "Pass the thread id once: positionally or as thread_id.")
            if not isinstance(langgraph_thread_id, str) or not langgraph_thread_id:
                raise self._c._error(None, "invalid_request", "thread_id is a non-empty string.")
            page = self.list(thread_id=langgraph_thread_id, status=status, limit=limit, offset=offset, trace_id=trace_id,
                             select=select, headers=headers, params=params, error_only=error_only)
            if not isinstance(page, dict) or not isinstance(page.get("runs"), list):
                raise self._c._error(None, "invalid_response", "The server returned a run list without a runs array.")
            return page["runs"] if select is not None else [self._langgraph_run(run) for run in page["runs"]]
        extra = _extra_headers(self._c, headers)
        if select is not None:
            if isinstance(select, str) or not isinstance(select, (list, tuple)) or not select or any(f not in _SELECT_FIELDS for f in select):
                raise self._c._error(None, "invalid_request", "select is a non-empty list of: " + ", ".join(_SELECT_FIELDS) + ".")
        if trace_id is not None:
            if not isinstance(trace_id, str) or not 1 <= len(trace_id.encode("utf-16-le", "surrogatepass")) // 2 <= 256:
                raise self._c._error(None, "invalid_request", "trace_id is one non-empty trace id of at most 256 characters.")
            if thread_id is not None:
                raise self._c._error(None, "invalid_request", "trace_id filters the run list across threads; it is not used with thread_id.")
        if status is None and trace_id is None and limit is None and offset is None and not filters:
            answer = self._get(_with_params(self._c, _runs_path(thread_id), params), extra)
            return answer if select is None else self._project(answer, select)
        status = filters.get("status") if status is None else self._status_query(status)
        limit = 10 if limit is None else limit
        offset = 0 if offset is None else offset
        if type(limit) is not int or not 1 <= limit <= 1000 or type(offset) is not int or not 0 <= offset < 2**53:
            raise self._c._error(None, "invalid_request", "limit is a whole number from 1 to 1000 and offset a whole number from 0 to 9007199254740991.")
        query = _query({"status": status, "traceId": trace_id, "project": filters.get("project"), "feedbackKey": filters.get("feedbackKey"),
                        "feedbackValue": filters.get("feedbackValue"), "limit": limit, "offset": offset})
        answer = self._get(_with_params(self._c, _runs_path(thread_id) + query, params), extra)
        if not isinstance(answer, dict) or "runs" not in answer or not isinstance(answer["runs"], list):
            raise self._c._error(None, "invalid_response", "The server returned a run list without a runs array.")
        return answer if select is None else self._project(answer, select)
    def iterate(self, *, thread_id=None, status: Optional[Union[types.RunStatus, Sequence[types.RunStatus]]] = None, trace_id: Optional[str] = None,
                project: Optional[str] = None, feedback: Optional[Dict[str, str]] = None, error_only: Optional[bool] = None,
                entry_id: Optional[str] = None, since=None, before=None, limit: Optional[int] = None, offset: Optional[int] = None,
                headers=None, params=None, **unsupported) -> Iterator[RunListItem]:
        """Yield every run the filters match, page by page (limit is the page size, default 100).

        The runs.list filters go to the server. entry_id (a glob: * any run of characters, ? one character), since (created at or
        after) and before (created before) are applied to each page here; since and before take a timezone-aware datetime, epoch
        milliseconds or an ISO 8601 string. Invalid filters raise RemoteAgentError when iteration starts, before any request.
        Stopping the loop stops the requests.

        Iteration reads a live, newest-first list by offset: the list route has no cursor. A run id is yielded once, so a run
        created during iteration cannot repeat one already read, but that new run can be missed. Run the loop again to see it.
        """
        _runs_filters.refuse_unknown(self._c._error, unsupported, True)
        _runs_filters.server_query(self._c._error, project=project, feedback=feedback, error_only=error_only, status=status, thread_id=thread_id)
        keep = _runs_filters.client_filter(self._c._error, entry_id=entry_id, since=since, before=before)
        size = 100 if limit is None else limit
        at = 0 if offset is None else offset
        if type(size) is not int or not 1 <= size <= 1000 or type(at) is not int or not 0 <= at < 2**53:
            raise self._c._error(None, "invalid_request", "limit is the page size, a whole number from 1 to 1000, and offset a whole number from 0 to 9007199254740991.")
        seen = set()
        while True:
            page = self.list(thread_id=thread_id, status=status, trace_id=trace_id, project=project, feedback=feedback, error_only=error_only,
                             limit=size, offset=at, headers=headers, params=params)
            for run in page["runs"]:
                run_id = run.get("id") if isinstance(run, dict) else None
                if isinstance(run_id, str):
                    if run_id in seen:
                        continue
                    seen.add(run_id)
                if keep is None or keep(run):
                    yield run
            following = page.get("nextOffset")
            if following is None:
                return
            if type(following) is not int or following <= at:
                raise self._c._error(None, "invalid_response", f"The run list answered nextOffset {following!r} after offset {at}; it must move forward.")
            at = following
    def _project(self, answer, select):
        """The run page with each run reduced to the selected fields, as LangGraph names them."""
        if not isinstance(answer, dict) or not isinstance(answer.get("runs"), list):
            raise self._c._error(None, "invalid_response", "The server returned a run list without a runs array.")
        def view(run):
            preset = run.get("preset")
            source = {"run_id": run.get("id"), "thread_id": run.get("threadId"),
                      "assistant_id": preset.get("id") if isinstance(preset, dict) and "id" in preset else run.get("entryId"),
                      "created_at": run.get("createdAt"), "updated_at": run.get("updatedAt"),
                      "status": run.get("status"), "metadata": run.get("metadata")}
            return {name: source[name] for name in select if source[name] is not None or name in ("thread_id",)}
        return {**answer, "runs": [view(run) for run in answer["runs"]]}
    def _status_query(self, status) -> str:
        """The runs.list ``status`` query value: one known status, or distinct known statuses joined with commas.
        The refusals are the TypeScript client's sentences, word for word."""
        def named(value):
            if not isinstance(value, str):
                raise self._c._error(None, "invalid_request", _STATUS_REFUSAL)
            if value == "timeout":
                raise self._c._error(None, "invalid_request", _STATUS_TIMEOUT_REFUSAL)
            native = _STATUS_ALIASES.get(value, value)
            if native not in _RUN_STATUSES:
                raise self._c._error(None, "invalid_request", _STATUS_REFUSAL)
            return native
        if isinstance(status, str):
            return named(status)
        if not isinstance(status, Sequence) or isinstance(status, (bytes, bytearray)) or len(status) == 0:
            raise self._c._error(None, "invalid_request", _STATUS_REFUSAL)
        members = []
        for member in status:
            native = named(member)
            if native in members:
                raise self._c._error(None, "invalid_request", _STATUS_REFUSAL)
            members.append(native)
        return ",".join(members)
    def join(self, run_id=_MISSING, second=_MISSING, *, thread_id=_MISSING, cancel_on_disconnect=False, raise_error=_MISSING,
             headers=None, params=None) -> Run:
        """Waits for the run to end or stop to wait, and returns the run view; the client's timeout does not apply, as in
        LangGraph. The langgraph-sdk form runs.join(thread_id, run_id), or raise_error=, returns the run's state values
        instead, as runs.wait does: a failed or cancelled run raises (raise_error=False returns {"__error__": ...}).
        cancel_on_disconnect=True is refused. headers and params are sent. The thread form refuses a run on another
        thread (404, run_not_found)."""
        run, thread = self._run_ref(run_id, second, thread_id)
        paired = thread is not None
        self._no_cancel_on_disconnect(cancel_on_disconnect)
        if raise_error is not _MISSING and not isinstance(raise_error, bool):
            raise self._refuse("raise_error is True or False.")
        joined = self._c._waiting("GET", _with_params(self._c, f"/studio/v1/runs/{_id(run)}/join", params), headers=_extra_headers(self._c, headers) or None, early=True)
        self._on_thread(joined, thread, run)
        return self._values(joined, True if raise_error is _MISSING else raise_error) if paired or raise_error is not _MISSING else joined
    def cancel(self, run_id=_MISSING, second=_MISSING, *, thread_id=_MISSING, action="interrupt", wait: bool = False,
               headers=None, params=None) -> Run:
        """With wait=True, join after a successful interrupt and return the joined run.

        For rollback or without wait, return the cancel response unchanged. Invalid wait values fail before dispatch;
        refusals from either request keep their status, code and details. Neither request is retried.
        runs.cancel(run_id, action) is the Omega form; runs.cancel(thread_id, run_id, *, action=..., wait=...) is langgraph-sdk's,
        and it first checks the run is on that thread (404, run_not_found otherwise).
        """
        if second in ("interrupt", "rollback") and thread_id is _MISSING:
            run_id, action, second = run_id, second, _MISSING
        if action not in ("interrupt", "rollback"):
            raise self._c._error(None, "invalid_request", "action is interrupt or rollback.")
        run_id, thread = self._run_ref(run_id, second, thread_id)
        if not isinstance(wait, bool):
            raise self._c._error(None, "invalid_request", "wait is a boolean.")
        extra = _extra_headers(self._c, headers)
        if thread is not None:
            self._read_on(run_id, thread, extra, params)
        joins = wait and action != "rollback"
        path = _with_params(self._c, f"/studio/v1/runs/{_id(run_id)}/cancel" + ("" if action == "interrupt" else _query({"action": action})), params)
        # A cancel that goes on to join is not cut off by the client's timeout, as in the JavaScript client.
        run = self._c._waiting("POST", path, {}, extra or None) if joins else self._c.request("POST", path, {}, extra or None)
        return self.join(run_id, headers=extra or None) if joins else run
    def cancel_many(self, *, thread_id=None, run_ids=None, status=None, action="interrupt") -> RunsCancelled:
        """Cancel several runs in one POST /studio/v1/runs/cancel; return the server's cancelled and skipped ids.

        Pass run_ids (a list or tuple of 1 to 100 distinct ids), or thread_id with status pending (queued runs),
        running or all. action is interrupt (the default; checkpoints are kept) or rollback (each run is deleted).
        Refused with invalid_request before any request: neither or both of run_ids and thread_id, status with
        run_ids or missing with thread_id, another status or action, run_ids that is not a list or tuple, holds
        blank, malformed, duplicate or non-string ids, or has 0 or more than 100 of them, and a blank or malformed
        thread_id. str subclasses are sent as plain strings. One request, no retries.
        """
        def refuse(message):
            return self._c._error(None, "invalid_request", message)
        def name(value):
            if not isinstance(value, str) or not value.strip(_JS_TRIMMED) or _LONE_SURROGATE.search(value):
                return None
            return str.__str__(value)
        if not isinstance(action, str) or action not in ("interrupt", "rollback"):
            raise refuse("action is interrupt or rollback.")
        action = str.__str__(action)
        if run_ids is not None and thread_id is not None:
            raise refuse("thread_id together with run_ids is not supported by this server yet: pass run_ids alone, or thread_id with status.")
        if run_ids is None and thread_id is None and status is not None:
            raise refuse("status without thread_id (every run with that status) is not supported by this server yet: "
                         "pass thread_id with status, or run_ids.")
        if (run_ids is None) == (thread_id is None):
            raise refuse("runs.cancel_many takes exactly one of run_ids or thread_id.")
        if run_ids is not None:
            if status is not None:
                raise refuse("status selects a thread's runs; it is not used with run_ids.")
            if not isinstance(run_ids, (list, tuple)) or not 1 <= len(run_ids) <= 100:
                raise refuse("run_ids is a list or tuple of 1 to 100 distinct run ids.")
            ids = [name(run_id) for run_id in run_ids]
            if any(run_id is None for run_id in ids):
                raise refuse("run_ids holds nonblank, well-formed string ids.")
            if len(set(ids)) != len(ids):
                raise refuse("run_ids holds distinct ids.")
            return self._c.request("POST", "/studio/v1/runs/cancel", {"runIds": ids, "action": action})
        thread = name(thread_id)
        if thread is None:
            raise refuse("thread_id is a nonblank, well-formed string.")
        if not isinstance(status, str) or status not in ("pending", "running", "all"):
            raise refuse("status is pending, running or all; it is required with thread_id.")
        return self._c.request("POST", "/studio/v1/runs/cancel", {"threadId": thread, "status": str.__str__(status), "action": action})
    def state(self, run_id) -> RunState: return self._c.request("GET", f"/studio/v1/runs/{_id(run_id)}/state")
    def rerun(self, run_id, policy=None, *, background=False, idempotency_key=None) -> Run:
        """A new run with the run's input on its thread; the run it repeats stays as it is."""
        path, body = f"/studio/v1/runs/{_id(run_id)}/rerun", {} if policy is None else policy
        # Without background the server answers when the run stops: no client timeout, as for wait.
        return self._c.request("POST", path, body, _start_headers(True, idempotency_key)) if background else self._c._waiting("POST", path, body, _key(idempotency_key), early=True)
    def continue_run(self, run_id, body=None, *, background=False) -> Run:
        """Continue an interrupted or paused run from its last durable checkpoint (same run id and input)."""
        return self._c.request("POST", f"/studio/v1/runs/{_id(run_id)}/continue", {} if body is None else body, _run_headers(background))
    def resume(self, run_id, body, *, background=False) -> Run:
        """Resume a run waiting at its current checkpoint, with the decision its approval node waits for."""
        return self._c.request("POST", f"/studio/v1/runs/{_id(run_id)}/resume", body, _run_headers(background))
    def checkpoints(self, run_id, *, limit=None, before=None) -> CheckpointPage:
        """The run's checkpoints, newest first; pass the page's before to read the next, older page."""
        return self._c.request("GET", f"/studio/v1/runs/{_id(run_id)}/checkpoints" + _query({"limit": limit, "before": before}))
    def checkpoint(self, run_id, checkpoint_id) -> CheckpointState: return self._c.request("GET", f"/studio/v1/runs/{_id(run_id)}/checkpoints/{_id(checkpoint_id)}")
    def preview_fork(self, run_id, body) -> ForkPreview:
        """The plan of a fork (with a patch) or replay (without) from one of the run's checkpoints; nothing is created."""
        return self._c.request("POST", f"/studio/v1/runs/{_id(run_id)}/fork?dryRun=1", body)
    def fork(self, run_id, body, *, background=False, idempotency_key=None) -> ForkResult:
        """A new run on the run's thread from one of its checkpoints, optionally with edited node output; returns run and plan."""
        return self._c.request("POST", f"/studio/v1/runs/{_id(run_id)}/fork", body, _run_headers(background, idempotency_key))

_STORE_ITEMS = "/studio/v1/store/items"

class _Store:
    """The deployment's keyed memory store. Namespaces are lists of strings; values are JSON objects."""
    def __init__(self, client): self._c = client
    def _ns(self, namespace):
        if isinstance(namespace, (str, bytes)):
            raise self._c._error(None, "invalid_request", "A namespace is a list of strings, not a single string.")
        return list(namespace)
    def _body(self, fields): return {k: self._ns(v) if k in ("namespace_prefix", "prefix", "suffix") else v for k, v in fields.items() if v is not None}
    def _headers(self, headers):
        """Per-call headers, sent over the client's own; checked before any request."""
        checked = _checked_headers(headers)
        if isinstance(checked, str):
            raise self._c._error(None, "invalid_request", checked)
        return checked
    def _ttl_seconds(self, ttl):
        """LangGraph's ttl in minutes as the server's whole seconds (1 to 31536000), refused before any request otherwise.
        Decimal minutes such as 2.05 (123 s) do not multiply to an exact float, so a product within a billionth (relative)
        of a whole number is sent rounded."""
        if isinstance(ttl, bool) or not isinstance(ttl, (int, float)) or not 0 < ttl <= 525600:
            raise self._c._error(None, "invalid_request", "ttl is positive minutes that convert to whole seconds, at most 525600 (one year).")
        product = ttl * 60
        seconds = round(product)
        if seconds < 1 or abs(product - seconds) > 1e-9 * seconds:
            raise self._c._error(None, "invalid_request", "ttl is positive minutes that convert to whole seconds, at most 525600 (one year).")
        return int(seconds)
    def put_item(self, namespace, key, value, *, index=None, ttl=None, ttl_seconds=None, headers=None) -> StoreItem:
        """index: field names to embed, or False for none; ttl: minutes until expiry (as in LangGraph), or ttl_seconds:
        whole seconds; None keeps it forever. Giving both ttl and ttl_seconds is refused. headers: extra request headers
        for this call, sent over the client's."""
        extra = self._headers(headers)
        if ttl is not None and ttl_seconds is not None:
            raise self._c._error(None, "invalid_request", "Give ttl (minutes) or ttl_seconds, not both.")
        if ttl is not None:
            ttl_seconds = self._ttl_seconds(ttl)
        return self._c.request("PUT", _STORE_ITEMS, {"namespace": self._ns(namespace), "key": key, "value": value, **self._body({"ttlSeconds": ttl_seconds, "index": index})}, extra)
    def get_item(self, namespace, key, *, refresh_ttl=None, headers=None) -> StoreItem:
        extra = self._headers(headers)
        return self._c.request("GET", _STORE_ITEMS + _query({"namespace": self._ns(namespace), "key": key, "refresh_ttl": refresh_ttl}), headers=extra)
    def delete_item(self, namespace, key, *, headers=None) -> StoreDeleted:
        extra = self._headers(headers)
        return self._c.request("DELETE", _STORE_ITEMS + _query({"namespace": self._ns(namespace), "key": key}), headers=extra)
    def search_items(self, namespace_prefix, *, filter=None, query=None, limit=None, offset=None, refresh_ttl=None, headers=None) -> StoreSearchResult:
        extra = self._headers(headers)
        return self._c.request("POST", _STORE_ITEMS + "/search", self._body({"namespace_prefix": namespace_prefix, "filter": filter, "query": query, "limit": limit, "offset": offset, "refresh_ttl": refresh_ttl}), extra)
    def list_namespaces(self, *, prefix=None, suffix=None, max_depth=None, limit=None, offset=None, headers=None) -> Namespaces:
        extra = self._headers(headers)
        return self._c.request("POST", "/studio/v1/store/namespaces", self._body({"prefix": prefix, "suffix": suffix, "max_depth": max_depth, "limit": limit, "offset": offset}), extra)

_CRONS = "/studio/v1/crons"

_CRON_SORT_BY = {"createdAt": "createdAt", "created_at": "createdAt", "nextRunAt": "nextRunAt", "next_run_at": "nextRunAt",
                 "next_run_date": "nextRunAt"}
_MAX_SAFE = 2 ** 53 - 1
# The view fields crons.search's select names, each spelling as the wire field. A cron's run input (payload) is not
# one, and the cron view has no assistant id, user id or clock reading to show.
_CRON_SELECT = {"id": "id", "cron_id": "id", "schedule": "schedule", "timezone": "timezone", "entry": "entry",
                "threadId": "threadId", "thread_id": "threadId", "newThread": "newThread", "onRunCompleted": "onRunCompleted",
                "on_run_completed": "onRunCompleted", "paused": "paused", "nextRunAt": "nextRunAt", "next_run_at": "nextRunAt",
                "next_run_date": "nextRunAt", "lastRunAt": "lastRunAt", "lastRunId": "lastRunId", "lastSkippedAt": "lastSkippedAt",
                "createdAt": "createdAt", "created_at": "createdAt", "createdBy": "createdBy", "webhook": "webhook",
                "endTime": "endTime", "end_time": "endTime", "metadata": "metadata", "updatedAt": "updatedAt",
                "updated_at": "updatedAt"}

def _cron_selection(select):
    """The wire names of a select, once each in the order given; None is no select."""
    if select is None:
        return None
    if not isinstance(select, (list, tuple)) or not select:
        raise ValueError("select is a non-empty list of cron fields.")
    wire = []
    for name in select:
        if not isinstance(name, str) or name not in _CRON_SELECT:
            raise ValueError(f"select names {name if isinstance(name, str) else 'a value that is not a field name'}, which a cron view "
                             f"does not have; it takes {', '.join(_CRON_SELECT)}. A cron's run input (payload) is not shown.")
        if _CRON_SELECT[name] not in wire:
            wire.append(_CRON_SELECT[name])
    return wire

def _cron_timezone(timezone):
    """A tzinfo as its IANA name (a zoneinfo.ZoneInfo's key, UTC for datetime.timezone.utc); other values pass unchanged."""
    from datetime import timezone as fixed, tzinfo
    if not isinstance(timezone, tzinfo):
        return timezone
    if timezone is fixed.utc:
        # LangGraph sends it as its name, UTC; other keyless zones have no IANA name to send.
        return "UTC"
    key = getattr(timezone, "key", None)
    if not isinstance(key, str) or not key:
        raise ValueError(f"timezone {timezone!r} has no IANA key; pass a zoneinfo.ZoneInfo or a name such as 'America/New_York'.")
    return key

def _cron_paused(paused, enabled):
    """LangGraph's enabled is the inverse of paused; giving both raises, so they cannot disagree. None leaves it off."""
    if paused is not None and not isinstance(paused, bool):
        raise ValueError("paused must be a boolean or None.")
    if enabled is not None and not isinstance(enabled, bool):
        raise ValueError("enabled must be a boolean or None.")
    if paused is not None and enabled is not None:
        raise ValueError("Give paused or enabled, not both.")
    return paused if enabled is None else not enabled

def _cron_end_time(value, name="end_time"):
    """A cron's end time as the wire takes it: an ISO 8601 string, or a datetime as its isoformat (a naive one is read as UTC by the server)."""
    from datetime import datetime
    if isinstance(value, datetime):
        return value.isoformat()
    if not isinstance(value, str) or value == "":
        raise ValueError(f"{name} is a datetime or an ISO 8601 date and time string.")
    return value

def _cron_config(value):
    """A cron's run config: a dict holding only configurable (a dict)."""
    if not isinstance(value, dict):
        raise ValueError("config is a dict with an optional configurable.")
    extra = next((key for key in value if key != "configurable"), None)
    if extra is not None:
        raise ValueError(f"config.{extra} is not supported by this server; only config.configurable is.")
    if "configurable" in value and not isinstance(value["configurable"], dict):
        raise ValueError("config.configurable is a dict.")
    return value

def _cron_context(value):
    if not isinstance(value, dict):
        raise ValueError("context is a dict.")
    return value

def _cron_nodes(value, name):
    if not isinstance(value, (list, tuple)) or not all(isinstance(node, str) and node for node in value):
        raise ValueError(f"{name} is a list of non-empty node id strings.")
    return list(value)

def _cron_controls(end_time, config, context, interrupt_before, interrupt_after) -> dict:
    """The wire fields of LangGraph's end_time, config, context and interrupt lists; None is not given."""
    out = {}
    if end_time is not None:
        out["endTime"] = _cron_end_time(end_time)
    if config is not None:
        out["config"] = _cron_config(config)
    if context is not None:
        out["context"] = _cron_context(context)
    if interrupt_before is not None or interrupt_after is not None:
        out["breakpoints"] = {**({} if interrupt_before is None else {"before": _cron_nodes(interrupt_before, "interrupt_before")}),
                              **({} if interrupt_after is None else {"after": _cron_nodes(interrupt_after, "interrupt_after")})}
    return out

def _unseen(page, seen):
    """The crons of a page whose own id was not on an earlier page. Pages are separate reads, not a snapshot: a cron
    created, deleted or rescheduled between them shifts the later pages, so one already read can come back. A full
    page with none of these ends the paging, so a server that ignores the offset cannot keep it going."""
    for cron in page:
        cron_id = cron.get("id") if isinstance(cron, dict) else None
        if isinstance(cron_id, str):
            if cron_id in seen:
                continue
            seen.add(cron_id)
        yield cron

class _Crons:
    """The deployment's crons: each starts a run at the times its schedule names. Create bodies pass through as given."""
    def __init__(self, client): self._c = client

    def _keyword_body(self, assistant_id, schedule, input, metadata, webhook, webhook_context, multitask_strategy,
                      durability, timezone, on_run_completed, refused, enabled=None, checkpoint_during=None,
                      stream_mode=None, stream_subgraphs=None, stream_resumable=None, end_time=None, config=None,
                      context=None, interrupt_before=None, interrupt_after=None) -> dict:
        """Check the keywords, read the assistant's entry once (the lookup `assistants.get_graph` uses) and build the body."""
        if refused:
            name = next(iter(refused))
            if "paused" in refused and enabled is not None:
                raise ValueError("Give enabled or paused, not both: enabled=False creates the cron paused, "
                                 "and enabled=True creates it running.")
            raise ValueError(f"A cron takes no {name}.")
        if not isinstance(assistant_id, str) or assistant_id == "":
            raise ValueError("assistant_id is a non-empty string.")
        if not isinstance(schedule, str):
            raise ValueError("A cron's schedule is a string.")
        for name, value in (("enabled", enabled), ("checkpoint_during", checkpoint_during),
                            ("stream_subgraphs", stream_subgraphs), ("stream_resumable", stream_resumable)):
            if value is not None and not isinstance(value, bool):
                raise ValueError(f"{name} is True or False.")
        if stream_mode is not None:
            modes = [stream_mode] if isinstance(stream_mode, str) else stream_mode
            if not isinstance(modes, (list, tuple)) or not modes or not all(isinstance(mode, str) and mode for mode in modes):
                raise ValueError('stream_mode is a stream mode or a non-empty list of stream modes, such as "values" or ["values", "updates"].')
            stream_mode = list(modes)
        if checkpoint_during is not None:
            # LangGraph's client sends checkpoint_during as given (langgraph-sdk 0.4.14 _sync/cron.py: the create payload
            # at ~l.268, create_for_thread's at ~l.150; deprecated there in favour of durability, schema.py:108
            # Durability = Literal["sync", "async", "exit"]). Its docstring pairs "async" with checkpoint_during=True and
            # "sync" with False. This server takes "async" (a LangGraph bridge entry saves checkpoints in the background,
            # any other entry saves each one as "sync"), so True (checkpoints saved during the run) is sent as "async", the
            # mode LangGraph's own client maps it to, and False as "exit" (saved when the run stops), the mode that saves none during it.
            mapped = "async" if checkpoint_during else "exit"
            if durability is not None and durability != mapped:
                raise ValueError(f"durability {durability!r} conflicts with checkpoint_during={checkpoint_during}, "
                                 f"which sends durability {mapped!r}. Give one of them.")
            durability = mapped
        # The keyword checks and conflicts come first, as in the JS client; the time zone is converted last.
        if timezone is not _MISSING:
            timezone = _cron_timezone(timezone)
        body = {"schedule": schedule, "input": input}
        for key, value in (("metadata", metadata), ("webhook", webhook), ("webhookContext", webhook_context),
                           ("multitaskStrategy", multitask_strategy), ("durability", durability), ("timezone", timezone),
                           ("streamMode", stream_mode), ("streamSubgraphs", stream_subgraphs),
                           ("streamResumable", stream_resumable)):
            if value is not _MISSING and value is not None:
                body[key] = value
        if enabled is not None:
            body["paused"] = not enabled
        body.update(_cron_controls(end_time, config, context, interrupt_before, interrupt_after))
        if on_run_completed is not None:
            body["newThread"], body["onRunCompleted"] = True, on_run_completed
        body["entry"] = self._c.assistants._entry_id(assistant_id)
        body["preset"] = {"id": assistant_id}
        return body

    @staticmethod
    def _one_form(assistant_id, body, name):
        """The assistant id or the dict body, from the positional or the `body=` argument; never both, never neither."""
        if body is not _MISSING:
            if assistant_id is not _MISSING:
                raise TypeError(f"{name}() takes an assistant id or a body, not both.")
            return body
        if assistant_id is _MISSING:
            raise TypeError(f"{name}() needs an assistant id or a body.")
        return assistant_id

    @staticmethod
    def _body_form(refused, *keywords):
        """A body sent as given takes no keywords."""
        if refused or any(value is not _MISSING and value is not None for value in keywords):
            raise TypeError("A cron body takes no keyword arguments; pass an assistant id to use them.")

    def create(self, assistant_id=_MISSING, *, body=_MISSING, schedule=_MISSING, input=None, metadata=None, webhook=None,
               webhook_context=None, multitask_strategy=None, durability=None, timezone=None, on_run_completed=None,
               enabled=None, checkpoint_during=None, stream_mode=None, stream_subgraphs=None, stream_resumable=None,
               end_time=None, config=None, context=None, interrupt_before=None, interrupt_after=None, **refused) -> Cron:
        """Create a cron. A dict is sent as the body unchanged. A str is an assistant id, with LangGraph's keywords:
        schedule, input, metadata, webhook, webhook_context, multitask_strategy, durability, timezone (an IANA name, or a
        zoneinfo.ZoneInfo sent as its key, datetime.timezone.utc as UTC; another keyless tzinfo raises ValueError), on_run_completed
        (which also starts each firing on a new thread), enabled, checkpoint_during, stream_mode, stream_subgraphs and
        stream_resumable. enabled=False creates the cron paused ("paused": true on the wire) and enabled=True creates it
        running; give enabled or paused (on a body), not both. checkpoint_during is sent as durability: True as "async"
        (LangGraph's own mapping; a LangGraph bridge entry saves checkpoints in the background), False as "exit";
        give durability too only when it agrees. stream_mode is a mode or a list of modes. stream_mode, stream_subgraphs
        and stream_resumable are carried into the run each firing starts. end_time (a datetime or an ISO 8601 string)
        stops the schedule: no firing is due at or after it. config (only configurable) and context ride each firing's
        run as its metadata, and interrupt_before and interrupt_after are node lists, as on a run. Any other name is
        refused before any request.
        `body=` names the dict form as a keyword."""
        assistant_id = self._one_form(assistant_id, body, "create")
        if not isinstance(assistant_id, str):
            self._body_form(refused, schedule, input, metadata, webhook, webhook_context, multitask_strategy, durability, timezone,
                            on_run_completed, enabled, checkpoint_during, stream_mode, stream_subgraphs, stream_resumable,
                            end_time, config, context, interrupt_before, interrupt_after)
            return self._c.request("POST", _CRONS, assistant_id)
        if schedule is _MISSING:
            raise TypeError("create() needs the keyword schedule.")
        body = self._keyword_body(assistant_id, schedule, input, metadata, webhook, webhook_context, multitask_strategy,
                                  durability, timezone, on_run_completed, refused, enabled, checkpoint_during,
                                  stream_mode, stream_subgraphs, stream_resumable, end_time, config, context,
                                  interrupt_before, interrupt_after)
        return self._c.request("POST", _CRONS, body)

    def create_for_thread(self, thread_id, assistant_id=_MISSING, *, body=_MISSING, schedule=_MISSING, input=None,
                          metadata=None, webhook=None, webhook_context=None, multitask_strategy=None, durability=None,
                          timezone=None, on_run_completed=None, enabled=None, checkpoint_during=None, stream_mode=None,
                          stream_subgraphs=None, stream_resumable=None, end_time=None, config=None, context=None,
                          interrupt_before=None, interrupt_after=None, **refused) -> Cron:
        """Create a cron on a thread. A dict as the second argument (or `body=`) is sent as the body unchanged; a str
        is an assistant id with the keywords and refusals of `create`, except on_run_completed: a thread's cron has no
        new thread per firing, so it is refused before any request."""
        assistant_id = self._one_form(assistant_id, body, "create_for_thread")
        path = f"/studio/v1/threads/{_id(thread_id)}/crons"
        if not isinstance(assistant_id, str):
            self._body_form(refused, schedule, input, metadata, webhook, webhook_context, multitask_strategy, durability, timezone,
                            on_run_completed, enabled, checkpoint_during, stream_mode, stream_subgraphs, stream_resumable,
                            end_time, config, context, interrupt_before, interrupt_after)
            return self._c.request("POST", path, assistant_id)
        if on_run_completed is not None:
            # A thread's cron has no new thread per firing, so the combination is refused here, before any request.
            raise ValueError("A cron on a thread takes no on_run_completed; it starts a new thread for each firing, so use crons.create.")
        if schedule is _MISSING:
            raise TypeError("create_for_thread() needs the keyword schedule.")
        body = self._keyword_body(assistant_id, schedule, input, metadata, webhook, webhook_context, multitask_strategy,
                                  durability, timezone, on_run_completed, refused, enabled, checkpoint_during,
                                  stream_mode, stream_subgraphs, stream_resumable, end_time, config, context,
                                  interrupt_before, interrupt_after)
        return self._c.request("POST", path, body)
    def list(self) -> CronList: return self._c.request("GET", _CRONS)
    def count(self, *, entry=None, thread_id=_MISSING, paused=None, enabled=None, metadata=None, assistant_id=None) -> int:
        """Count matching crons with one POST /studio/v1/crons/count, without retries.

        assistant_id (non-empty string) matches the assistant a cron was made from, or the entry (graph name) it runs.

        entry (non-empty string) and thread_id (non-empty string) match exactly; paused is a boolean;
        enabled (LangGraph's name) is its inverse, sent as paused, and giving both raises ValueError;
        metadata (a dict) matches crons whose saved run metadata holds each key with an equal value;
        None for entry, paused or enabled, or an omitted thread_id, leaves that filter off. thread_id=None counts
        only unbound crons: the server has no such filter, so the client pages POST /studio/v1/crons/search
        by 100, oldest first, and counts crons whose own threadId is null; the pages are separate reads, not a
        snapshot. Invalid filters raise ValueError before any request.
        """
        body = self._filter(entry, thread_id, paused, enabled, metadata, assistant_id)
        if thread_id is None:
            # Oldest first, so a cron created while the pages are read lands after them rather than shifting them.
            return len(self._unbound({**body, "sortBy": "createdAt", "sortOrder": "asc"}, None))
        result = self._c.request("POST", f"{_CRONS}/count", body)
        value = result["count"] if isinstance(result, dict) and "count" in result else None
        if type(value) is not int or value < 0:
            raise self._c._error(None, "invalid_response", "POST /studio/v1/crons/count returned no non-negative integer count.")
        return value
    def search(self, *, entry=None, thread_id=_MISSING, paused=None, enabled=None, metadata=None, sort_by=None,
               sort_order=None, limit=10, offset=0, assistant_id=None, select=None) -> List[Cron]:
        """Return a page of matching crons from POST /studio/v1/crons/search, in server order, without retries.

        Filters are those of count. select is a non-empty list of the cron fields each result has (id is always there),
        by their names or LangGraph's snake_case ones; metadata and updatedAt are shown only when selected, and a
        cron's run input (payload) is not shown, so it raises ValueError. sort_by is "createdAt"/"created_at" or "nextRunAt"/"next_run_at"/"next_run_date"
        (server default createdAt); sort_order is "asc" or "desc" (server default desc); None leaves either
        to the server. limit is an integer from 1 to 1000; a limit above 100 is requested in successive
        pages of 100 until the limit is met, a page comes back short or the reported total is reached.
        offset is an integer from 0 to 2**53 - 1. thread_id=None pages the search route by 100 and keeps
        crons whose own threadId is null, then applies offset and limit to those. A read of more than one
        page is not a snapshot: a cron created, deleted or rescheduled between pages shifts the later ones, so
        a cron already returned (same id) is skipped and one can be missed. Invalid options raise
        ValueError before any request.
        """
        body = self._filter(entry, thread_id, paused, enabled, metadata, assistant_id)
        chosen = _cron_selection(select)
        # Crons on no thread are matched here by their own threadId, so the server must send it; it is dropped again if not asked for.
        sent = chosen + ["threadId"] if chosen is not None and thread_id is None and "threadId" not in chosen else chosen
        if sent is not None:
            body["select"] = sent
        if sort_by is not None:
            if not isinstance(sort_by, str) or sort_by not in _CRON_SORT_BY:
                raise ValueError("sort_by must be createdAt, nextRunAt, created_at, next_run_at or next_run_date.")
            body["sortBy"] = _CRON_SORT_BY[sort_by]
        if sort_order is not None:
            if sort_order not in ("asc", "desc"):
                raise ValueError("sort_order must be asc or desc.")
            body["sortOrder"] = sort_order
        if type(limit) is not int or not 1 <= limit <= 1000 or type(offset) is not int or not 0 <= offset <= _MAX_SAFE:
            raise ValueError("limit must be an integer from 1 to 1000 and offset an integer from 0 to 2**53 - 1.")
        if thread_id is None:
            found = self._unbound(body, offset + limit)[offset:offset + limit]
            if sent is chosen:
                return found
            return [{key: value for key, value in cron.items() if key != "threadId"} for cron in found]
        crons, seen = [], set()
        while True:
            requested = min(100, limit - len(crons))
            page, total = self._page(body, requested, offset)
            fresh = list(_unseen(page, seen))
            crons.extend(fresh)
            offset += len(page)
            if (len(crons) >= limit or len(page) < requested or not fresh or total is not None and offset >= total
                    or offset > _MAX_SAFE):
                return crons
    def _filter(self, entry, thread_id, paused, enabled, metadata=None, assistant_id=None):
        if assistant_id is not None and (not isinstance(assistant_id, str) or not assistant_id):
            raise ValueError("assistant_id must be a non-empty string or None.")
        if entry is not None and (not isinstance(entry, str) or not entry):
            raise ValueError("entry must be a non-empty string or None.")
        if thread_id is not _MISSING and thread_id is not None and (not isinstance(thread_id, str) or not thread_id):
            raise ValueError("thread_id must be a non-empty string or None.")
        if metadata is not None and not isinstance(metadata, dict):
            raise ValueError("metadata must be a dict of keys and the values they must equal, or None.")
        paused = _cron_paused(paused, enabled)
        return {field: value for field, value in (("entry", entry), ("paused", paused), ("metadata", metadata), ("assistantId", assistant_id)) if value is not None} | (
            {"threadId": thread_id} if isinstance(thread_id, str) else {})
    def _page(self, body, limit, offset):
        result = self._c.request("POST", f"{_CRONS}/search", {**body, "limit": limit, "offset": offset})
        if not isinstance(result, dict) or not isinstance(result.get("crons"), list):
            raise self._c._error(None, "invalid_response", "POST /studio/v1/crons/search returned no crons array.")
        total = result.get("total")
        # A longer answer than asked for is cut to the page size, as the JavaScript client does.
        return result["crons"][:limit], total if type(total) is int and total >= 0 else None
    def _unbound(self, body, wanted):
        # The server has no unbound-only filter; page by 100 and keep crons whose own threadId is null.
        matches, offset, seen = [], 0, set()
        while wanted is None or len(matches) < wanted:
            page, total = self._page(body, 100, offset)
            fresh = list(_unseen(page, seen))
            matches.extend(cron for cron in fresh
                           if isinstance(cron, dict) and "threadId" in cron and cron["threadId"] is None)
            offset += len(page)
            if len(page) < 100 or not fresh or total is not None and offset >= total or offset > _MAX_SAFE:
                break
        return matches
    def get(self, cron_id) -> Cron: return self._c.request("GET", f"{_CRONS}/{_id(cron_id)}")
    def update(self, cron_id, *, paused=_MISSING, enabled=_MISSING, schedule=_MISSING, timezone=_MISSING,
               input=_MISSING, metadata=_MISSING, stream_mode=_MISSING, stream_subgraphs=_MISSING, stream_resumable=_MISSING,
               end_time=_MISSING, config=_MISSING, context=_MISSING, interrupt_before=_MISSING, interrupt_after=_MISSING,
               webhook=_MISSING, durability=_MISSING, multitask_strategy=_MISSING, on_run_completed=_MISSING) -> Cron:
        """Replace only supplied fields; input=None sends JSON null. paused, schedule, timezone and metadata given as None
        are not given, as in a create and in the JavaScript client's undefined. enabled (LangGraph's name) is the inverse of paused
        and is sent as paused; giving both raises, and enabled=None is not given. timezone is an IANA name, or a
        zoneinfo.ZoneInfo sent as its key. stream_mode (a mode or a list of modes), stream_subgraphs and stream_resumable
        are checked as in a create and carried into each firing's run; None is not given. end_time (a datetime or an ISO
        8601 string) moves the end time and end_time=None clears it, as in LangGraph's client; omit it to leave it.
        config (only configurable) and context replace the saved ones; interrupt_before and interrupt_after each replace their own side, and a side left out is kept ([] clears one). webhook
        (None clears it), durability ("sync" or "exit") and multitask_strategy replace the run settings each firing
        takes; on_run_completed ("keep" or "delete") changes only a cron created with on_run_completed (a new thread
        per firing), and the server refuses it on another. Invalid options raise ValueError before dispatch."""
        # None is not given, as in a create.
        paused, schedule, timezone, metadata = (_MISSING if value is None else value for value in (paused, schedule, timezone, metadata))
        if paused is not _MISSING and not isinstance(paused, bool):
            raise ValueError("paused must be a boolean.")
        if enabled is None:
            enabled = _MISSING
        stream_mode, stream_subgraphs, stream_resumable = (None if value is _MISSING else value
                                                           for value in (stream_mode, stream_subgraphs, stream_resumable))
        if enabled is not _MISSING:
            if not isinstance(enabled, bool):
                raise ValueError("enabled must be a boolean.")
            if paused is not _MISSING:
                raise ValueError("Give paused or enabled, not both.")
            paused = not enabled
        for name, value in (("stream_subgraphs", stream_subgraphs), ("stream_resumable", stream_resumable)):
            if value is not None and not isinstance(value, bool):
                raise ValueError(f"{name} is True or False.")
        if stream_mode is not None:
            modes = [stream_mode] if isinstance(stream_mode, str) else stream_mode
            if not isinstance(modes, (list, tuple)) or not modes or not all(isinstance(mode, str) and mode for mode in modes):
                raise ValueError('stream_mode is a stream mode or a non-empty list of stream modes, such as "values" or ["values", "updates"].')
            stream_mode = list(modes)
        if timezone is not _MISSING:
            timezone = _cron_timezone(timezone)
        for field, value in (("schedule", schedule), ("timezone", timezone)):
            if value is not _MISSING and (not isinstance(value, str) or not value):
                raise ValueError(f"{field} must be a non-empty string.")
        if metadata is not _MISSING and not isinstance(metadata, dict):
            raise ValueError("metadata must be a JSON object.")
        controls = _cron_controls(
            None if end_time is _MISSING or end_time is None else end_time, None if config is _MISSING else config,
            None if context is _MISSING else context, None if interrupt_before is _MISSING else interrupt_before,
            None if interrupt_after is _MISSING else interrupt_after)
        body = {field: value for field, value in (("paused", paused), ("schedule", schedule),
                ("timezone", timezone), ("input", input), ("metadata", metadata), ("streamMode", stream_mode),
                ("streamSubgraphs", stream_subgraphs), ("streamResumable", stream_resumable))
                if value is not _MISSING and (value is not None or field == "input")}
        body.update(controls)
        if end_time is None:
            body["endTime"] = None
        if webhook is not _MISSING:
            if webhook is not None and (not isinstance(webhook, str) or not webhook):
                raise ValueError("webhook is a non-empty string, or None to clear it.")
            body["webhook"] = webhook
        if durability is not _MISSING and durability is not None:
            if durability not in ("sync", "exit"):
                raise ValueError('durability is "sync" or "exit".')
            body["durability"] = durability
        if multitask_strategy is not _MISSING and multitask_strategy is not None:
            if not isinstance(multitask_strategy, str) or not multitask_strategy:
                raise ValueError("multitask_strategy is a non-empty string.")
            body["multitaskStrategy"] = multitask_strategy
        if on_run_completed is not _MISSING and on_run_completed is not None:
            if on_run_completed not in ("keep", "delete"):
                raise ValueError('on_run_completed is "keep" or "delete".')
            body["onRunCompleted"] = on_run_completed
        if not body:
            raise ValueError("Supply at least one cron field to update.")
        return self._c.request("PATCH", f"{_CRONS}/{_id(cron_id)}", body)
    def run(self, cron_id, *, idempotency_key=None) -> Run:
        """Start one background run now, even while paused, without changing the cron's schedule. Never retried."""
        return self._c.request("POST", f"{_CRONS}/{_id(cron_id)}/run", {}, _key(idempotency_key))
    def pause(self, cron_id) -> Cron: return self._c.request("PATCH", f"{_CRONS}/{_id(cron_id)}", {"paused": True})
    def resume(self, cron_id) -> Cron: return self._c.request("PATCH", f"{_CRONS}/{_id(cron_id)}", {"paused": False})
    def delete(self, cron_id) -> CronDeleted: return self._c.request("DELETE", f"{_CRONS}/{_id(cron_id)}")

def _recursion_limit(run):
    """The limit a failed run reached: 0 when the run stopped at its recursion (step) limit without recording the number,
    the number when it does, None when the run failed another way. Read from the run's stop reason, else a step error that
    names GraphRecursionError or the runner's step limit."""
    reason = run.get("stopReason") if isinstance(run.get("stopReason"), dict) else {}
    steps = run.get("steps") if isinstance(run.get("steps"), list) else []
    by_step = any(isinstance(step, dict) and isinstance(step.get("error"), str)
                  and ("GraphRecursionError" in step["error"] or "exceeded max supersteps" in step["error"]) for step in steps)
    if reason.get("kind") != "step_limit" and not by_step:
        return None
    metadata = run.get("metadata") if isinstance(run.get("metadata"), dict) else {}
    for candidate in (reason.get("stepLimit"), metadata.get("recursionLimit"), metadata.get("studioStepLimit")):
        if type(candidate) is int and candidate > 0:
            return candidate
    # A run that does not record the limit still names it in LangGraph's own error text.
    for step in steps:
        named = re.search(r"Recursion limit of (\d+) reached", step["error"]) if isinstance(step, dict) and isinstance(step.get("error"), str) else None
        if named and int(named.group(1)) > 0:
            return int(named.group(1))
    return 0

def _recursion_message(limit):
    """The message of a recursion-limit failure: the limit when the run records one (0 is none), and no run content."""
    return "The run reached its recursion limit" + ("." if limit == 0 else f" ({limit}).")

def _interrupt_item(record):
    """One pending interrupt as LangGraph shapes it: {"id", "value"}, the value being the interrupt's own payload (the interrupts
    record's input) and the id the record's /studio/v1/interrupts id, without the Omega record's other fields."""
    return {"id": record.get("id"), "value": record.get("input")}

def _stream_settings(client, *, max_reconnects=10, reconnect_delay=0.5, idle_timeout=45):
    """An EventStream's reconnect count, delay and idle timeout, refused before any request when out of range."""
    if not isinstance(max_reconnects, int) or max_reconnects < 0 or not all(isinstance(v, (int, float)) and math.isfinite(v) and v >= 0 for v in (reconnect_delay, idle_timeout)) or idle_timeout == 0:
        raise client._error(None, "invalid_request", "Use a nonnegative reconnect count/delay and a positive finite idle timeout.")
    return max_reconnects, reconnect_delay, idle_timeout

_STREAM_MODES = ("values", "updates", "messages", "messages-tuple", "custom", "debug", "events", "tasks", "checkpoints")
_UNSUPPORTED_STREAM_MODES = ("tools", "lifecycle")


class EventStream:
    # The run as it started; set on a stream from runs.stream only.
    run: Run
    last_event_id: Optional[str]

    def __init__(self, client, path, *, kind="run", last_event_id=None, max_reconnects=10, reconnect_delay=0.5, idle_timeout=45,
                 frame_view=None, headers=None, start=None, modes=()):
        _stream_settings(client, max_reconnects=max_reconnects, reconnect_delay=reconnect_delay, idle_timeout=idle_timeout)
        self._c, self._path, self._kind = client, path, kind
        self._view, self._headers, self._modes = frame_view, dict(headers or {}), tuple(modes)
        self.last_event_id, self._max, self._delay, self._idle = last_event_id, max_reconnects, reconnect_delay, idle_timeout
        self._closed, self._opened, self._response, self._start = False, False, None, start
    def close(self):
        self._closed = True
        response = self._response
        if response is not None:
            # HTTPResponse.close alone can wait on another thread's buffered read.
            try: response.fp.raw._sock.shutdown(socket.SHUT_RDWR)
            except (AttributeError, OSError): pass
            response.close()
    def __iter__(self) -> Iterator[StreamPart]:
        if self._opened: raise self._c._error(None, "invalid_request", "A stream can be read only once.")
        self._opened = True
        return self._read() if self._view is None else self._langgraph(self._read())
    def _langgraph(self, parts):
        """LangGraph's framing of the run's parts: metadata first, mode parts named as LangGraph names them, a failed run's
        error part, and end last. Parts that are not mode parts are left out, as the LangGraph route leaves them out.
        A bridge entry's server already sends LangGraph's {"__interrupt__": [...]} part for a pause: those parts are held to
        the end of the run, and a run that ends waiting keeps them (one interrupt part per pause), with an id that is not a
        pending row's id rewritten to the row's id (see _interrupt_parts). A waiting run whose server sent none in updates or
        values, as a native workflow's, has {"__interrupt__": [{"id", "value"}]} added for each of those modes that was asked
        for: the value is the interrupt's payload (the record's input) and the id its /studio/v1/interrupts id."""
        self._begin()
        if self._closed:
            return
        segments = urlsplit(self._path).path.split("/")
        run_id = unquote(segments[segments.index("runs") + 1]) if "runs" in segments else None
        thread = getattr(self, "run", None)
        thread_id = thread.get("threadId") if isinstance(thread, dict) and isinstance(thread.get("threadId"), str) else None
        yield StreamPart("metadata", {"run_id": run_id, "thread_id": thread_id}, None)
        held = []
        for part in parts:
            event, data = part.event, part.data
            if event == "studio.replayed":
                continue
            if event == "studio.error" or event == "studio.end" and isinstance(data, dict) and data.get("status") == "failed":
                yield StreamPart("error", self._failed_frame(run_id) if event == "studio.end"
                                 else {"error": "RunError", "message": "The run stream failed."}, None)
            if event in ("studio.error", "studio.end"):
                added = []
                if event == "studio.end" and isinstance(data, dict) and data.get("status") == "waiting" and run_id is not None:
                    added = self._interrupt_parts(run_id, held)
                yield from held
                yield from added
                yield StreamPart("end", None, None)
                return
            if not (isinstance(data, dict) and "mode" in data):
                continue
            namespace = data.get("ns")
            name = "messages" if event == "messages-tuple" else event
            payload = data.get("data")
            if event == "values" and isinstance(payload, dict) and "values" in payload:
                payload = payload["values"]
            if name in ("updates", "values") and not namespace and isinstance(payload, dict) and isinstance(payload.get("__interrupt__"), list):
                held.append(StreamPart(name, payload, part.id))
                continue
            yield StreamPart(name + ("|" + "|".join(namespace) if isinstance(namespace, list) and namespace else ""), payload, part.id)
        yield from held
    def _begin(self):
        """Starts the run of a stream from runs.stream, once, on the first read."""
        if self._start is not None and not self._closed:
            start, self._start = self._start, None
            self.run, self._path = start()
    def _failed_frame(self, run_id):
        """The error part of a run that ended failed. A run that stopped at its recursion limit is LangGraph's GraphRecursionError
        with its message, which names the limit when the run records one; any other failure keeps RunError."""
        try:
            limit = _recursion_limit(self._c.request("GET", f"/studio/v1/runs/{_id(run_id)}")) if run_id is not None else None
        except RemoteAgentError:
            limit = None
        if limit is None:
            return {"error": "RunError", "message": "The run failed."}
        return {"error": "GraphRecursionError", "message": _recursion_message(limit) if limit == 0 else (
            f"Recursion limit of {limit} reached without hitting a stop condition. You can increase the limit by setting the "
            "`recursion_limit` config key.\nFor troubleshooting, visit: https://docs.langchain.com/oss/python/langgraph/errors/GRAPH_RECURSION_LIMIT")}
    def _interrupt_parts(self, run_id, held):
        """The interrupt parts of a run that ended waiting. The held server parts are rewritten in place: an id that is not a
        pending row's id, but the LangGraph id a row's key carries as langgraph:id:<id>, becomes the row's id, so it resolves
        through the interrupts routes (an id matching no row is left as sent). The client's own part is returned for each of
        updates and values that was asked for and has no held part. Nothing is requested when neither mode was asked for."""
        asked = [mode for mode in ("updates", "values") if mode in self._modes]
        if not asked:
            return []
        listed = self._c.request("GET", "/studio/v1/interrupts" + _query({"status": "pending", "runId": run_id})).get("interrupts")
        rows = [record for record in listed if isinstance(record, dict)] if isinstance(listed, list) else []
        ids = {row.get("id") for row in rows}
        by_key = {row.get("key"): row.get("id") for row in rows}
        for index, part in enumerate(held):
            items = [({**item, "id": by_key.get("langgraph:id:" + item["id"], item["id"])}
                      if isinstance(item, dict) and isinstance(item.get("id"), str) and item["id"] not in ids else item)
                     for item in part.data["__interrupt__"]]
            held[index] = StreamPart(part.event, {**part.data, "__interrupt__": items}, part.id)
        sent = {part.event for part in held}
        items = [_interrupt_item(record) for record in rows]
        return [StreamPart(mode, {"__interrupt__": items}, None) for mode in asked if items and mode not in sent]
    def _read(self):
        self._begin()
        attempts, connections = 0, 0
        while not self._closed:
            data, event, event_id, delivered = [], "message", None, False
            headers = {**self._headers, "accept": "text/event-stream", **({"last-event-id": self.last_event_id} if self.last_event_id is not None else {})}
            connections += 1
            try:
                with self._c._open("GET", self._path, headers=headers, timeout=self._idle) as response:
                    self._response = response
                    if self._closed: return
                    for line in io.TextIOWrapper(response, encoding="utf-8-sig", errors="replace", newline=None):
                        if self._closed: return
                        line = line.rstrip("\n")
                        if line.startswith(":"):
                            delivered = True
                            continue
                        if not line:
                            if data:
                                payload = "\n".join(data)
                                try: payload = json.loads(payload)
                                except ValueError: pass
                                if event_id is not None: self.last_event_id = event_id
                                if self._kind == "run" and event == "studio.error" and self._view is not None:
                                    yield StreamPart(event, payload, event_id)
                                    return
                                if self._kind == "run" and event == "studio.error":
                                    raise self._c._error(None, "stream_failed", payload.get("error", "The run stream failed.") if isinstance(payload, dict) else "The run stream failed.")
                                delivered = True
                                yield StreamPart(event, payload, event_id)
                                if self._kind == "run" and event == "studio.end": return
                            data, event, event_id = [], "message", None
                            continue
                        field, _, value = line.partition(":")
                        value = value.removeprefix(" ")
                        if field == "data": data.append(value)
                        elif field == "event": event = value or "message"
                        elif field == "id" and "\0" not in value: event_id = value
            except RemoteAgentError as error:
                if not error._transport_failure and not (connections > 1 and error.status in (502, 503, 504)): raise
            except (OSError, HTTPException, ValueError):
                if self._closed: return
            finally:
                self._response = None
            if self._closed: return
            attempts = 1 if delivered else attempts + 1
            if attempts > self._max: raise self._c._error(None, "stream_dropped", "The stream dropped without progress.", {"lastEventId": self.last_event_id})
            time.sleep(self._delay)

def connect(url, token, *, timeout=45, headers=None, connect_timeout=None) -> Client:
    return Client(url, token, timeout=timeout, headers=headers, connect_timeout=connect_timeout)


_DEFAULT_URL = "http://localhost:8080"


def _resolved_credentials(url, api_key):
    """(url, key) for get_client and get_sync_client: an omitted url is OMEGA_URL, else http://localhost:8080 (omega serve's
    default port); an omitted api_key is OMEGA_API_KEY. LANGGRAPH_, LANGSMITH_ and LANGCHAIN_ keys are not read, so a key meant for
    another service is not sent to this server. With no key the client cannot authenticate: it is refused (invalid_token)."""
    url = url if url is not None else (os.environ.get("OMEGA_URL", "").strip() or _DEFAULT_URL)
    key = api_key if api_key is not None else os.environ.get("OMEGA_API_KEY", "").strip()
    if not isinstance(url, str) or not isinstance(key, str):
        raise ValueError("url and api_key must be strings")
    if not key:
        raise RemoteAgentError(None, "invalid_token", "No bearer token: pass api_key, or set OMEGA_API_KEY. The agent server requires "
                               "a bearer token, so api_key=None does not mean unauthenticated, and LANGSMITH_API_KEY, LANGCHAIN_API_KEY and "
                               "LANGGRAPH_API_KEY are not read.")
    return url, key


def get_sync_client(*, url: Optional[str] = None, api_key: Optional[str] = None, headers=None, timeout=45, connect_timeout=None) -> Client:
    """Return the existing synchronous client using LangGraph constructor names; every keyword is optional.
    url defaults to OMEGA_URL, else http://localhost:8080; api_key defaults to OMEGA_API_KEY (see _resolved_credentials)."""
    url, key = _resolved_credentials(url, api_key)
    return connect(url, key, timeout=timeout, headers=headers, connect_timeout=connect_timeout)


def get_client(*, url: Optional[str] = None, api_key: Optional[str] = None, headers=None, timeout=45, connect_timeout=None):
    """Return the asyncio client; construction is synchronous and sends no request. Defaults as get_sync_client."""
    from .aio import get_client as create_client
    return create_client(url=url, api_key=api_key, headers=headers, timeout=timeout, connect_timeout=connect_timeout)

from ._tool import as_tool
from ._traces import Trace, TraceNode, _Traces

from ._graph import RemoteGraph

from ._prompts import Prompt, PromptCompileError, _Prompts, compile_prompt
from .sandbox import (
    AsyncSandbox,
    AsyncSandboxFiles,
    BuiltSandboxImage,
    ExecResult,
    ExecStreamEvent,
    FileEntry,
    FileWatchEvent,
    PortInfo,
    Sandbox,
    SandboxError,
    SandboxFiles,
    SandboxImage,
    SandboxImageStep,
    SandboxInfo,
    SandboxLogEntry,
    SandboxMetrics,
    SnapshotInfo,
    VolumeInfo,
    VolumeMount,
)
from .fleet import (
    AsyncFleetClient,
    AsyncFleetEventStream,
    FleetAgent,
    FleetApproval,
    FleetApprovalDecision,
    FleetAuthError,
    FleetBudget,
    FleetBudgetCap,
    FleetBudgetError,
    FleetClient,
    FleetConflictError,
    FleetControlResult,
    FleetDeleteResult,
    FleetError,
    FleetEventStream,
    FleetForkResult,
    FleetLogEntry,
    FleetNotFoundError,
    FleetRateLimitError,
    FleetRun,
    FleetRunMessage,
    FleetSchedule,
    FleetScheduleRun,
    FleetScheduleRunResult,
    FleetServerError,
    FleetStreamEvent,
    FleetTrigger,
    FleetTriggerReceipt,
    FleetTriggerRotateResult,
    FleetValidationError,
)
from .sandbox_extras import (
    FRONTIER_SANDBOX_TEMPLATES,
    AuthProxyResponse,
    AuthProxyRule,
    CodeArtifact,
    CodeResult,
    FrontierSandboxTemplate,
    GrepMatch,
    ImageLayer,
    ImageRecord,
    OmegaLangChainSandbox,
    ProcessInfo,
    SandboxAuthProxy,
    SandboxCodeInterpreter,
    SandboxGit,
    SandboxImageRegistry,
    SandboxPorts,
    SandboxProcesses,
    WarmPoolBucket,
    WarmPoolStatus,
    get_frontier_template,
    image_from_dockerfile,
)


def __getattr__(name):
    if name == "OmegaStore":
        from .langgraph_store import OmegaStore
        globals()[name] = OmegaStore
        return OmegaStore
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


# Kept at the end of the module so the line numbers cited by the public docs do not move.
from ._version import __version__  # noqa: E402
from . import _telemetry as _omega_telemetry  # noqa: E402
_omega_telemetry.instrument_client_class(Client)

__all__ = [
    'types',
    'StreamPart',
    'aevaluate',
    'evaluate',
    'FileTraceSink',
    'InMemoryTraceSink',
    'set_trace_sink',
    'trace_sink',
    'traced',
    'wrap_openai',
    'Assistant',
    'AssistantCatalog',
    'AssistantDeleted',
    'AssistantDiff',
    'AssistantSubgraphs',
    'AssistantVersion',
    'CheckpointPage',
    'CheckpointState',
    'Command',
    'Cron',
    'CronDeleted',
    'CronList',
    'Dataset',
    'DatasetDeleted',
    'DatasetList',
    'DatasetRowAdded',
    'DatasetRowsAdded',
    'DatasetRowDeleted',
    'DatasetRowPreview',
    'DatasetRowUpdated',
    'EntryList',
    'EntrySchemas',
    'EvaluatorCreate',
    'EvaluatorDeleted',
    'EvaluatorList',
    'EvaluatorVersion',
    'Experiment',
    'ExperimentComparison',
    'ExperimentCreate',
    'ExperimentList',
    'ForkPreview',
    'ForkResult',
    'GraphDocument',
    'HistoryPage',
    'ThreadHistoryState',
    'Interrupt',
    'InterruptList',
    'InterruptResolution',
    'ListedReceipt',
    'Receipt',
    'ReceiptBreak',
    'ReceiptList',
    'ReceiptVerification',
    'InterruptResolved',
    'InterruptsResolved',
    'JsonObject',
    'MultitaskStrategy',
    'Namespaces',
    'Run',
    'RunCreateMetadata',
    'RunBreakpoints',
    'RunDeleted',
    'RunEvaluation',
    'RunEvaluationList',
    'RunEvaluationRequest',
    'RunList',
    'RunListItem',
    'RunsCancelled',
    'RunState',
    'ServerInfo',
    'StoreDeleted',
    'StoreItem',
    'StoreSearchResult',
    'Thread',
    'ThreadChatView',
    'ThreadDeleted',
    'ThreadField',
    'ThreadList',
    'ThreadSelected',
    'ThreadSelectedList',
    'ThreadState',
    'RunDrift',
    'RunMemory',
    'RunMemoryCreate',
    'RunMemoryCreated',
    'RunMemoryDeleted',
    'RunMemoryRecord',
    'CheckpointDrift',
    'RemoteAgentError',
    'APIStatusError',
    'BadRequestError',
    'AuthenticationError',
    'PermissionDeniedError',
    'NotFoundError',
    'ConflictError',
    'UnprocessableEntityError',
    'RateLimitError',
    'InternalServerError',
    'RemoteDefaultSetError',
    'Client',
    'EventStream',
    'connect',
    'get_sync_client',
    'get_client',
    'as_tool',
    'Trace',
    'TraceNode',
    'RemoteGraph',
    'Prompt',
    'PromptCompileError',
    'compile_prompt',
    'AsyncSandbox',
    'AsyncSandboxFiles',
    'BuiltSandboxImage',
    'ExecResult',
    'ExecStreamEvent',
    'FileEntry',
    'FileWatchEvent',
    'PortInfo',
    'Sandbox',
    'SandboxError',
    'SandboxFiles',
    'SandboxImage',
    'SandboxImageStep',
    'SandboxInfo',
    'SandboxLogEntry',
    'SandboxMetrics',
    'SnapshotInfo',
    'VolumeInfo',
    'VolumeMount',
    'AsyncFleetClient',
    'AsyncFleetEventStream',
    'FleetAgent',
    'FleetApproval',
    'FleetApprovalDecision',
    'FleetAuthError',
    'FleetBudget',
    'FleetBudgetCap',
    'FleetBudgetError',
    'FleetClient',
    'FleetConflictError',
    'FleetControlResult',
    'FleetDeleteResult',
    'FleetError',
    'FleetEventStream',
    'FleetForkResult',
    'FleetLogEntry',
    'FleetNotFoundError',
    'FleetRateLimitError',
    'FleetRun',
    'FleetRunMessage',
    'FleetSchedule',
    'FleetScheduleRun',
    'FleetScheduleRunResult',
    'FleetServerError',
    'FleetStreamEvent',
    'FleetTrigger',
    'FleetTriggerReceipt',
    'FleetTriggerRotateResult',
    'FleetValidationError',
    'FRONTIER_SANDBOX_TEMPLATES',
    'AuthProxyResponse',
    'AuthProxyRule',
    'CodeArtifact',
    'CodeResult',
    'FrontierSandboxTemplate',
    'GrepMatch',
    'ImageLayer',
    'ImageRecord',
    'OmegaLangChainSandbox',
    'ProcessInfo',
    'SandboxAuthProxy',
    'SandboxCodeInterpreter',
    'SandboxGit',
    'SandboxImageRegistry',
    'SandboxPorts',
    'SandboxProcesses',
    'WarmPoolBucket',
    'WarmPoolStatus',
    'get_frontier_template',
    'image_from_dockerfile',
    '__version__',
]
