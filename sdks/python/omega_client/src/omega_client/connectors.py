"""Enterprise Connector Catalog (400 verified connectors: 171 native REST/GraphQL
APIs with 2,235 real typed tools + 229 official dynamic MCP servers), Dynamic
BM25-IDF Tool Router, Tenant-Isolated Auth Vault, and Virtual MCP session client
for the Omega Python SDK.
"""

from __future__ import annotations

import base64
import gzip
import hashlib
import hmac
import json
import math
import os
import re
import secrets
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Mapping, Optional, Sequence, Tuple

__all__ = [
    "ConnectorSecurityError",
    "ConnectorValidationError",
    "ConnectorCatalog",
    "DynamicToolRouter",
    "TenantAuthVault",
    "VirtualMcpSession",
    "ConnectorClient",
    "create_connector_client",
    "get_connector_catalog",
    "assert_safe_outbound_url",
]

_DATA_FILE = Path(__file__).with_name("_connector_catalog_data.json.gz")
_STOP_WORDS = frozenset(
    {
        "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "in",
        "into", "is", "it", "of", "on", "or", "that", "the", "to", "with", "my",
        "me", "i", "we", "please", "can", "you", "need", "want", "using", "via",
    }
)
_PRIVATE_HOST_RE = [
    re.compile(r"^localhost$", re.I),
    re.compile(r"^127\."),
    re.compile(r"^10\."),
    re.compile(r"^192\.168\."),
    re.compile(r"^169\.254\."),
    re.compile(r"^0\.0\.0\.0$"),
    re.compile(r"^::1$"),
    re.compile(r"^fc[0-9a-f]{2}:", re.I),
    re.compile(r"^fd[0-9a-f]{2}:", re.I),
    re.compile(r"^fe80:", re.I),
    re.compile(r"^172\.(1[6-9]|2\d|3[0-1])\."),
    re.compile(r"\.internal$", re.I),
    re.compile(r"\.local$", re.I),
    re.compile(r"metadata\.google\.internal$", re.I),
]
_TOKENS_PER_TOOL = 148


class ConnectorSecurityError(RuntimeError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


class ConnectorValidationError(ValueError):
    def __init__(self, issues: Sequence[str]) -> None:
        super().__init__(f"Connector input validation failed: {'; '.join(issues)}")
        self.issues = list(issues)


def assert_safe_outbound_url(raw_url: str) -> urllib.parse.ParseResult:
    parsed = urllib.parse.urlparse(raw_url)
    if parsed.scheme not in ("https", "http"):
        raise ConnectorSecurityError("DISALLOWED_SCHEME", f"Disallowed scheme: {parsed.scheme}")
    if parsed.username or parsed.password:
        raise ConnectorSecurityError("EMBEDDED_CREDENTIALS", "URL must not embed credentials")
    host = (parsed.hostname or "").strip("[]").lower()
    if not host or any(pat.search(host) for pat in _PRIVATE_HOST_RE):
        raise ConnectorSecurityError("SSRF_BLOCKED", f"Blocked private/loopback/metadata host: {host}")
    return parsed


def _origin(url: urllib.parse.SplitResult) -> Tuple[str, str, Optional[int]]:
    return url.scheme, (url.hostname or "").lower(), url.port or {"http": 80, "https": 443}.get(url.scheme)


def _origin_text(url: urllib.parse.SplitResult) -> str:
    host = url.hostname or ""
    host = f"[{host}]" if ":" in host else host
    return f"{url.scheme}://{host}" + (f":{url.port}" if url.port is not None else "")


_NEUTRAL_HEADERS = ("accept", "accept-language", "range", "user-agent")


# The end of a word that names a key: api_key, accessToken, X-Amz-Signature; not keyword, author, design.
_KEY_NAME = re.compile(r"(?i)(?:key|token|secret|sig|signature|auth|authorization|credentials?|password)(?![a-z])")


def _names_key(name: str) -> bool:
    return _KEY_NAME.search(re.sub(r"([a-z])([A-Z])", r"\1 \2", name)) is not None


def _repeats_key(first: str, target: str, keys: Sequence[str]) -> bool:
    """Whether ``target`` repeats one of ``keys``, or the value of a parameter of ``first`` that is named like a key."""
    asked = urllib.parse.parse_qsl(urllib.parse.urlsplit(first).query, keep_blank_values=True)
    parts = [value or name for name, value in asked if _names_key(name)]
    query = urllib.parse.parse_qsl(urllib.parse.urlsplit(target).query, keep_blank_values=True)
    there = [text for pair in query for text in pair]
    once = urllib.parse.unquote(target)
    text = " ".join((target, once, urllib.parse.unquote(once)))
    return any(key and (key in there or key in text) for key in keys) or any(
        part and (part in there or (len(part) >= 8 and part in text)) for part in parts
    )


class _SameHostRedirect(urllib.request.HTTPRedirectHandler):
    """Follows a redirect on the same address, or from http to https on the same host name, with the key.

    To another host only a GET or HEAD goes on, for a file kept elsewhere: without its headers, to an address a
    connector may call, and not when that address repeats a key from the query.
    """

    max_redirections = 20
    # A service may answer a long call with a redirect to the same address until the result is there.
    max_repeats = 20

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[no-untyped-def]
        start = urllib.parse.urlsplit(req.full_url)
        first = getattr(req, "_omega_first", req.full_url)
        keys = getattr(req, "_omega_keys", ())
        try:
            target = urllib.parse.urlsplit(newurl)
            start_origin, target_origin = _origin(start), _origin(target)
        except ValueError:
            fp.close()
            raise ConnectorSecurityError(
                "REDIRECT_REFUSED",
                f"{_origin_text(start)} redirected the request to an address that cannot be read, so it was not followed.",
            ) from None
        upgraded = start.scheme == "http" and target.scheme == "https" and start_origin[1] == target_origin[1]
        leaves = start_origin != target_origin and not upgraded
        reads = req.get_method() in ("GET", "HEAD") and req.data is None
        if target.username or target.password or (
            leaves and (not reads or target.scheme not in ("http", "https") or _repeats_key(first, newurl, keys))
        ):
            fp.close()
            raise ConnectorSecurityError(
                "REDIRECT_REFUSED",
                f"{_origin_text(start)} redirected the request to {_origin_text(target)}, so it was not followed: "
                "a key or a body is only sent to the host and port it was set for, and not with a user name in the "
                "address. If the service has moved there, set that address instead.",
            )
        if leaves:
            try:
                assert_safe_outbound_url(newurl)
            except ConnectorSecurityError:
                fp.close()
                raise
        following = super().redirect_request(req, fp, code, msg, headers, newurl)
        if following is not None:
            following._omega_first = first  # type: ignore[attr-defined]
            following._omega_keys = keys  # type: ignore[attr-defined]
            if leaves:
                kept = {name: value for name, value in following.headers.items() if name.lower() in _NEUTRAL_HEADERS}
                following.headers = kept
        return following


_OPENER = urllib.request.build_opener(_SameHostRedirect())


def _assert_clean_header(name: str, value: str) -> None:
    if any(ch in name or ch in value for ch in ("\r", "\n", "\x00")):
        raise ConnectorSecurityError("HEADER_INJECTION", f"CRLF/NUL injection rejected in header {name}")


def _tokenize(text: str) -> List[str]:
    return [w for w in re.sub(r"[^a-z0-9]+", " ", text.lower()).split() if len(w) >= 2 and w not in _STOP_WORDS]


_CACHED_PAYLOAD: Optional[Dict[str, Any]] = None


def _load_payload() -> Dict[str, Any]:
    global _CACHED_PAYLOAD
    if _CACHED_PAYLOAD is None:
        with gzip.open(_DATA_FILE, "rt", encoding="utf-8") as fh:
            _CACHED_PAYLOAD = json.load(fh)
    return _CACHED_PAYLOAD


class ConnectorCatalog:
    """In-memory O(1)-indexed registry of 400 enterprise connectors (171 native APIs / 2,235 typed tools + 229 official dynamic MCP servers)."""

    def __init__(self, payload: Optional[Dict[str, Any]] = None) -> None:
        data = payload if payload is not None else _load_payload()
        self.version: str = data["version"]
        self.vertical_counts: Dict[str, int] = dict(data["verticalCounts"])
        self.auth_scheme_counts: Dict[str, int] = dict(data["authSchemeCounts"])
        self._by_slug: Dict[str, Dict[str, Any]] = {}
        self._tools: List[Dict[str, Any]] = []
        self._tool_by_name: Dict[str, Dict[str, Any]] = {}
        self.connectors: List[Dict[str, Any]] = []
        for raw_conn in data["connectors"]:
            slug = raw_conn["slug"]
            norm_tools: List[Dict[str, Any]] = []
            for raw_tool in raw_conn.get("tools", []):
                tname = raw_tool["name"]
                full_name = f"{slug}__{tname}"
                ann = raw_tool.get("annotations") or {}
                op = raw_tool.get("operation") or {}
                norm_tool = {
                    "name": tname,
                    "fullName": full_name,
                    "connectorSlug": slug,
                    "title": raw_tool.get("title", tname),
                    "description": raw_tool.get("description", ""),
                    "inputSchema": raw_tool.get("inputSchema") or {"type": "object", "properties": {}, "required": []},
                    "readOnly": bool(ann.get("readOnlyHint", raw_tool.get("readOnly", False))),
                    "destructive": bool(ann.get("destructiveHint", raw_tool.get("destructive", False))),
                    "idempotent": bool(ann.get("idempotentHint", raw_tool.get("idempotent", False))),
                    "defaultPosture": raw_tool.get("posture", "ask"),
                    "http": {
                        "method": op.get("method", "GET"),
                        "path": op.get("path", "/"),
                        "contentType": op.get("contentType", "application/json"),
                        "bodyStyle": op.get("bodyStyle", "json"),
                    },
                }
                norm_tools.append(norm_tool)
                self._tools.append(norm_tool)
                self._tool_by_name[full_name] = norm_tool
                self._tool_by_name[f"{slug}.{tname}"] = norm_tool
            norm_conn = dict(raw_conn)
            norm_conn["iconSvg"] = raw_conn.get("iconSvg") or raw_conn.get("svgIcon", "")
            norm_conn["tools"] = norm_tools
            self.connectors.append(norm_conn)
            self._by_slug[slug] = norm_conn

    @property
    def tools(self) -> List[Dict[str, Any]]:
        return self._tools

    def stats(self) -> Dict[str, Any]:
        native_api = sum(1 for c in self.connectors if c["tools"])
        mcp_remote = sum(1 for c in self.connectors if c.get("adapterKind") == "mcp-remote")
        mcp_local = sum(1 for c in self.connectors if c.get("adapterKind") == "mcp-local")
        dual = sum(1 for c in self.connectors if c.get("adapterKind") == "dual-rest-mcp")
        return {
            "version": self.version,
            "connectorCount": len(self.connectors),
            "nativeApiConnectorCount": native_api,
            "dualConnectorCount": dual,
            "mcpRemoteConnectorCount": mcp_remote,
            "mcpLocalConnectorCount": mcp_local,
            "officialMcpBackedCount": dual + mcp_remote + mcp_local,
            "toolCount": len(self._tools),
            "verticalCounts": dict(self.vertical_counts),
            "authSchemeCounts": dict(self.auth_scheme_counts),
        }

    def get(self, slug: str) -> Optional[Dict[str, Any]]:
        return self._by_slug.get(slug)

    def get_tool(self, full_name: str) -> Optional[Dict[str, Any]]:
        return self._tool_by_name.get(full_name)

    def list(
        self,
        *,
        query: Optional[str] = None,
        vertical: Optional[str] = None,
        auth_scheme: Optional[str] = None,
        limit: Optional[int] = None,
        offset: int = 0,
    ) -> List[Dict[str, Any]]:
        tokens = query.strip().lower().split() if query else []
        out: List[Dict[str, Any]] = []
        for c in self.connectors:
            if vertical and c["vertical"] != vertical:
                continue
            if auth_scheme and c["authScheme"] != auth_scheme:
                continue
            if tokens:
                hay = f"{c['slug']} {c['name']} {c['description']} {c['verticalLabel']}".lower()
                if not all(t in hay for t in tokens):
                    continue
            out.append(c)
        start = max(0, offset)
        return out[start : start + limit] if limit is not None else out[start:]

    def validate_tool_input(self, tool: Mapping[str, Any], args: Mapping[str, Any]) -> None:
        schema = tool.get("inputSchema", {})
        issues: List[str] = []
        for req in schema.get("required", []):
            val = args.get(req)
            if val is None or val == "":
                issues.append(f'missing required parameter "{req}"')
        props = schema.get("properties", {})
        for key, val in args.items():
            if val is None or key not in props:
                continue
            expected = props[key].get("type")
            if expected == "string" and not isinstance(val, str):
                issues.append(f'parameter "{key}" must be string')
            elif expected in ("number", "integer") and (isinstance(val, bool) or not isinstance(val, (int, float))):
                issues.append(f'parameter "{key}" must be {expected}')
            elif expected == "boolean" and not isinstance(val, bool):
                issues.append(f'parameter "{key}" must be boolean')
            elif expected == "array" and not isinstance(val, list):
                issues.append(f'parameter "{key}" must be array')
            elif expected == "object" and not isinstance(val, dict):
                issues.append(f'parameter "{key}" must be object')
        if issues:
            raise ConnectorValidationError(issues)

    def compile_request(
        self,
        tool: Mapping[str, Any],
        args: Mapping[str, Any],
        *,
        auth: Optional[Mapping[str, Any]] = None,
        base_url_override: Optional[str] = None,
    ) -> Dict[str, Any]:
        self.validate_tool_input(tool, args)
        conn = self._by_slug[tool["connectorSlug"]]
        base = (base_url_override or conn["baseUrl"]).rstrip("/")
        http = tool["http"]
        used_keys: set[str] = set()

        def _replace(match: re.Match[str]) -> str:
            k = match.group(1)
            used_keys.add(k)
            return urllib.parse.quote(str(args.get(k, "")), safe="")

        path = re.sub(r"\{([a-zA-Z0-9_.-]+)\}", _replace, http["path"])
        url = f"{base}{path if path.startswith('/') else '/' + path}"
        remaining = {k: v for k, v in args.items() if k not in used_keys and v is not None}

        headers: Dict[str, str] = {
            "Accept": "application/json",
            "User-Agent": "Omega-Python-Connector-SDK/2026.12",
        }
        query_params: Dict[str, str] = {}

        if auth:
            scheme = conn["authScheme"]
            spec = conn.get("authSpec", {})
            if scheme == "basic" and auth.get("username") is not None and auth.get("password") is not None:
                b64 = base64.b64encode(f"{auth['username']}:{auth['password']}".encode("utf-8")).decode("ascii")
                _assert_clean_header("Authorization", f"Basic {b64}")
                headers["Authorization"] = f"Basic {b64}"
            elif scheme == "api_key" and (auth.get("apiKey") or auth.get("accessToken")):
                tok = str(auth.get("apiKey") or auth.get("accessToken"))
                if spec.get("queryParam"):
                    query_params[spec["queryParam"]] = tok
                else:
                    h_name = spec.get("header", "X-API-Key")
                    h_val = f"{spec.get('prefix', '')}{tok}"
                    _assert_clean_header(h_name, h_val)
                    headers[h_name] = h_val
            elif auth.get("accessToken") or auth.get("apiKey"):
                tok = str(auth.get("accessToken") or auth.get("apiKey"))
                h_name = spec.get("header", "Authorization")
                h_val = f"{spec.get('prefix', 'Bearer ')}{tok}"
                _assert_clean_header(h_name, h_val)
                headers[h_name] = h_val

        body: Optional[str] = None
        if http["method"] in ("GET", "DELETE") or http.get("bodyStyle") == "query":
            for k, v in remaining.items():
                query_params[k] = json.dumps(v) if isinstance(v, (dict, list)) else str(v)
        elif remaining:
            headers["Content-Type"] = http.get("contentType", "application/json")
            body = json.dumps(remaining)

        if query_params:
            sep = "&" if "?" in url else "?"
            url = f"{url}{sep}{urllib.parse.urlencode(query_params)}"

        assert_safe_outbound_url(url)
        return {"url": url, "method": http["method"], "headers": headers, "body": body}

    def execute_tool(
        self,
        full_name: str,
        args: Mapping[str, Any],
        *,
        auth: Optional[Mapping[str, Any]] = None,
        dry_run: bool = True,
        timeout_sec: float = 15.0,
        base_url_override: Optional[str] = None,
        transport: Optional[Callable[[str, str, Dict[str, str], Optional[str]], Tuple[int, str]]] = None,
    ) -> Dict[str, Any]:
        t0 = time.perf_counter()
        tool = self._tool_by_name.get(full_name)
        if tool is None:
            return {
                "ok": False,
                "tool": full_name,
                "status": 404,
                "dryRun": dry_run,
                "latencyMs": round((time.perf_counter() - t0) * 1000, 3),
                "error": f"Tool not found: {full_name}",
            }
        compiled = self.compile_request(tool, args, auth=auth, base_url_override=base_url_override)
        if dry_run:
            return {
                "ok": True,
                "tool": tool["fullName"],
                "connector": tool["connectorSlug"],
                "status": 200,
                "dryRun": True,
                "latencyMs": round((time.perf_counter() - t0) * 1000, 3),
                "request": {
                    "method": compiled["method"],
                    "url": compiled["url"],
                    "headerNames": sorted(compiled["headers"].keys()),
                },
                "data": {
                    "simulated": True,
                    "connector": tool["connectorSlug"],
                    "action": tool["name"],
                    "endpoint": compiled["url"],
                },
            }

        if transport is not None:
            status, raw_body = transport(compiled["method"], compiled["url"], compiled["headers"], compiled["body"])
        else:
            req = urllib.request.Request(
                compiled["url"],
                data=compiled["body"].encode("utf-8") if compiled["body"] is not None else None,
                headers=compiled["headers"],
                method=compiled["method"],
            )
            key_param = self._by_slug[tool["connectorSlug"]].get("authSpec", {}).get("queryParam")
            sent_query = urllib.parse.parse_qs(urllib.parse.urlsplit(compiled["url"]).query)
            req._omega_keys = sent_query.get(key_param, [])  # type: ignore[attr-defined]
            try:
                with _OPENER.open(req, timeout=timeout_sec) as resp:
                    status = resp.status
                    raw_body = resp.read().decode("utf-8", errors="replace")
            except urllib.error.HTTPError as exc:
                status = exc.code
                raw_body = exc.read().decode("utf-8", errors="replace")

        try:
            parsed: Any = json.loads(raw_body) if raw_body else {}
        except ValueError:
            parsed = raw_body
        return {
            "ok": 200 <= status < 300,
            "tool": tool["fullName"],
            "connector": tool["connectorSlug"],
            "status": status,
            "dryRun": False,
            "latencyMs": round((time.perf_counter() - t0) * 1000, 3),
            "request": {
                "method": compiled["method"],
                "url": compiled["url"],
                "headerNames": sorted(compiled["headers"].keys()),
            },
            "data": parsed,
        }


class DynamicToolRouter:
    """Inverted-index BM25-IDF tool router over all 2,235 verified native REST/GraphQL connector tools."""

    def __init__(self, catalog: Optional[ConnectorCatalog] = None) -> None:
        self.catalog = catalog or get_connector_catalog()
        self._postings: Dict[str, List[Tuple[int, int]]] = {}
        self._doc_lengths: List[int] = []
        total_len = 0
        tools = self.catalog.tools
        n_docs = len(tools)

        for idx, tool in enumerate(tools):
            conn = self.catalog.get(tool["connectorSlug"]) or {}
            tf: Dict[str, int] = {}
            for text, weight in (
                (f"{tool['connectorSlug']} {conn.get('name', '')}", 4),
                (f"{tool['name']} {tool.get('title', '')}", 3),
                (
                    f"{tool.get('description', '')} {conn.get('verticalLabel', '')} "
                    f"{conn.get('description', '')} "
                    f"{' '.join(tool.get('inputSchema', {}).get('properties', {}).keys())}",
                    1,
                ),
            ):
                for tok in _tokenize(text):
                    tf[tok] = tf.get(tok, 0) + weight
            dl = sum(tf.values())
            self._doc_lengths.append(dl)
            total_len += dl
            for term, freq in tf.items():
                self._postings.setdefault(term, []).append((idx, freq))

        self._avg_dl = (total_len / n_docs) if n_docs else 1.0
        self._idf = {
            term: math.log((n_docs - len(pl) + 0.5) / (len(pl) + 0.5) + 1.0)
            for term, pl in self._postings.items()
        }

    def route(
        self,
        query: str,
        *,
        top_k: int = 5,
        vertical: Optional[str] = None,
        allowed_connectors: Optional[Iterable[str]] = None,
        denied_connectors: Optional[Iterable[str]] = None,
        read_only_only: bool = False,
    ) -> Dict[str, Any]:
        t0 = time.perf_counter()
        k = max(1, min(50, top_k))
        terms = list(dict.fromkeys(_tokenize(query)))
        allowed = set(allowed_connectors) if allowed_connectors is not None else None
        denied = set(denied_connectors) if denied_connectors is not None else None

        scores: Dict[int, float] = {}
        matched: Dict[int, List[str]] = {}
        k1, b = 1.5, 0.75
        for term in terms:
            pl = self._postings.get(term)
            if not pl:
                continue
            idf = self._idf[term]
            for doc_idx, tf in pl:
                dl = self._doc_lengths[doc_idx]
                denom = tf + k1 * (1.0 - b + b * (dl / self._avg_dl))
                scores[doc_idx] = scores.get(doc_idx, 0.0) + idf * ((tf * (k1 + 1.0)) / denom)
                matched.setdefault(doc_idx, []).append(term)

        lower_q = query.lower()
        tools = self.catalog.tools
        ranked: List[Dict[str, Any]] = []
        for doc_idx, raw_score in scores.items():
            tool = tools[doc_idx]
            conn = self.catalog.get(tool["connectorSlug"])
            if conn is None:
                continue
            if vertical and conn["vertical"] != vertical:
                continue
            if allowed is not None and conn["slug"] not in allowed:
                continue
            if denied is not None and conn["slug"] in denied:
                continue
            if read_only_only and not tool.get("readOnly"):
                continue

            boost = 0.0
            if conn["slug"] in lower_q or conn["name"].lower() in lower_q:
                boost += 4.5
            if tool["name"].replace("_", " ") in lower_q:
                boost += 3.0
            ranked.append(
                {
                    "tool": tool,
                    "connector": conn,
                    "score": round(raw_score + boost, 3),
                    "matchedTerms": matched.get(doc_idx, []),
                }
            )

        ranked.sort(key=lambda r: (-r["score"], r["tool"]["fullName"]))
        matches = ranked[:k]
        total_tools = len(tools)
        full_tokens = total_tools * _TOKENS_PER_TOOL
        routed_tokens = max(1, len(matches)) * _TOKENS_PER_TOOL
        reduction = round((1.0 - routed_tokens / full_tokens) * 100.0, 2) if full_tokens else 0.0
        return {
            "query": query,
            "matches": matches,
            "routingLatencyMs": round((time.perf_counter() - t0) * 1000, 3),
            "candidatePoolSize": len(ranked),
            "totalCatalogTools": total_tools,
            "estimatedFullCatalogTokens": full_tokens,
            "estimatedRoutedTokens": routed_tokens,
            "tokenReductionPct": reduction,
        }


class TenantAuthVault:
    """Tenant-isolated credential store using per-tenant HKDF-SHA256 authenticated envelopes
    (stdlib-only authenticated stream cipher + HMAC-SHA256 MAC), zero-plaintext metadata,
    secret redaction, and constant-time HMAC webhook replay verification.
    """

    def __init__(self, master_key_hex: Optional[str] = None) -> None:
        self._master_key = bytes.fromhex(master_key_hex) if master_key_hex else secrets.token_bytes(32)
        if len(self._master_key) != 32:
            raise ConnectorSecurityError("INVALID_MASTER_KEY", "Master key must be 32 bytes (64 hex chars)")
        self._envelopes: Dict[str, Tuple[bytes, bytes, bytes]] = {}
        self._meta: Dict[str, Dict[str, Any]] = {}
        self._secrets: set[str] = set()

    def _derive_keys(self, tenant_id: str) -> Tuple[bytes, bytes]:
        enc_key = hmac.new(self._master_key, f"enc:{tenant_id}".encode("utf-8"), hashlib.sha256).digest()
        mac_key = hmac.new(self._master_key, f"mac:{tenant_id}".encode("utf-8"), hashlib.sha256).digest()
        return enc_key, mac_key

    @staticmethod
    def _keystream(enc_key: bytes, nonce: bytes, length: int) -> bytes:
        chunks: List[bytes] = []
        counter = 0
        while sum(len(c) for c in chunks) < length:
            chunks.append(hmac.new(enc_key, nonce + counter.to_bytes(4, "big"), hashlib.sha256).digest())
            counter += 1
        return b"".join(chunks)[:length]

    def store_connection(
        self,
        tenant_id: str,
        connector_slug: str,
        auth_scheme: str,
        material: Mapping[str, Any],
        *,
        label: Optional[str] = None,
        scopes: Sequence[str] = (),
    ) -> Dict[str, Any]:
        key = f"{tenant_id}::{connector_slug}"
        enc_key, mac_key = self._derive_keys(tenant_id)
        nonce = secrets.token_bytes(16)
        plaintext = json.dumps(dict(material), sort_keys=True).encode("utf-8")
        stream = self._keystream(enc_key, nonce, len(plaintext))
        ciphertext = bytes(a ^ b for a, b in zip(plaintext, stream))
        tag = hmac.new(mac_key, key.encode("utf-8") + nonce + ciphertext, hashlib.sha256).digest()
        self._envelopes[key] = (nonce, ciphertext, tag)

        for field_name in ("accessToken", "apiKey", "password"):
            val = material.get(field_name)
            if isinstance(val, str) and len(val) >= 6:
                self._secrets.add(val)

        now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        prev = self._meta.get(key)
        record = {
            "id": prev["id"] if prev else f"conn_{secrets.token_hex(8)}",
            "tenantId": tenant_id,
            "connectorSlug": connector_slug,
            "authScheme": auth_scheme,
            "label": label or f"{connector_slug} production",
            "scopes": list(scopes),
            "status": "connected",
            "createdAt": prev["createdAt"] if prev else now,
            "rotatedAt": now,
        }
        self._meta[key] = record
        return dict(record)

    def resolve_material(self, tenant_id: str, connector_slug: str) -> Optional[Dict[str, Any]]:
        key = f"{tenant_id}::{connector_slug}"
        meta = self._meta.get(key)
        env = self._envelopes.get(key)
        if not meta or meta["status"] != "connected" or env is None:
            return None
        nonce, ciphertext, tag = env
        enc_key, mac_key = self._derive_keys(tenant_id)
        expected_tag = hmac.new(mac_key, key.encode("utf-8") + nonce + ciphertext, hashlib.sha256).digest()
        if not hmac.compare_digest(tag, expected_tag):
            raise ConnectorSecurityError("VAULT_TAMPER_DETECTED", "Authenticated envelope MAC mismatch")
        stream = self._keystream(enc_key, nonce, len(ciphertext))
        plaintext = bytes(a ^ b for a, b in zip(ciphertext, stream))
        return json.loads(plaintext.decode("utf-8"))

    def revoke_connection(self, tenant_id: str, connector_slug: str) -> bool:
        key = f"{tenant_id}::{connector_slug}"
        meta = self._meta.get(key)
        if not meta:
            return False
        self._envelopes.pop(key, None)
        meta["status"] = "revoked"
        return True

    def redact_secrets(self, text: str) -> str:
        out = text
        for secret in self._secrets:
            out = out.replace(secret, "[REDACTED_SECRET]")
        return out

    @staticmethod
    def verify_webhook_signature(
        payload: str,
        secret: str,
        signature_header: str,
        timestamp_sec: int,
        *,
        now_sec: Optional[int] = None,
        tolerance_sec: int = 300,
        fmt: str = "hmac-sha256",
    ) -> Tuple[bool, Optional[str]]:
        now = int(time.time()) if now_sec is None else now_sec
        if abs(now - timestamp_sec) > tolerance_sec:
            return False, "timestamp outside replay tolerance window"
        if fmt == "stripe-v1":
            expected = hmac.new(secret.encode(), f"{timestamp_sec}.{payload}".encode(), hashlib.sha256).hexdigest()
            m = re.search(r"v1=([0-9a-fA-F]+)", signature_header)
            received = m.group(1) if m else ""
        elif fmt == "slack-v0":
            expected = hmac.new(secret.encode(), f"v0:{timestamp_sec}:{payload}".encode(), hashlib.sha256).hexdigest()
            received = signature_header.removeprefix("v0=")
        else:
            expected = hmac.new(secret.encode(), f"{timestamp_sec}.{payload}".encode(), hashlib.sha256).hexdigest()
            received = signature_header.removeprefix("sha256=")
        if not received or not hmac.compare_digest(expected, received):
            return False, "signature digest mismatch"
        return True, None


class VirtualMcpSession:
    """Virtual MCP JSON-RPC 2.0 session in `router` (2 meta-tools) or `direct` mode."""

    def __init__(
        self,
        tenant_id: str,
        *,
        mode: str = "router",
        connectors: Optional[Sequence[str]] = None,
        denied_connectors: Optional[Sequence[str]] = None,
        allow_destructive: bool = False,
        dry_run: bool = True,
        catalog: Optional[ConnectorCatalog] = None,
        router: Optional[DynamicToolRouter] = None,
        vault: Optional[TenantAuthVault] = None,
    ) -> None:
        self.tenant_id = tenant_id
        self.mode = mode
        self.connectors = list(connectors) if connectors is not None else None
        self.denied_connectors = set(denied_connectors or ())
        self.allow_destructive = allow_destructive
        self.dry_run = dry_run
        self.catalog = catalog or get_connector_catalog()
        self.router = router or DynamicToolRouter(self.catalog)
        self.vault = vault or TenantAuthVault()

    def list_tools(self) -> List[Dict[str, Any]]:
        if self.mode == "router":
            return [
                {"name": "omega_connectors_search", "description": "BM25-IDF search across 400 connectors (171 native APIs / 2,235 typed tools + 229 dynamic MCP servers)"},
                {"name": "omega_connectors_execute", "description": "Execute a typed enterprise connector tool via Auth Vault"},
            ]
        specs: List[Dict[str, Any]] = []
        for slug in self.connectors or ():
            if slug in self.denied_connectors:
                continue
            conn = self.catalog.get(slug)
            if conn:
                specs.extend(
                    {"name": t["fullName"], "description": t["description"], "inputSchema": t["inputSchema"]}
                    for t in conn["tools"]
                )
        return specs

    def handle_json_rpc(self, payload: Mapping[str, Any]) -> Dict[str, Any]:
        req_id = payload.get("id")
        method = payload.get("method")
        try:
            if method == "tools/list":
                return {"jsonrpc": "2.0", "id": req_id, "result": {"tools": self.list_tools()}}
            if method == "tools/call":
                params = payload.get("params") or {}
                name = str(params.get("name", ""))
                args = dict(params.get("arguments") or {})
                if name == "omega_connectors_search":
                    res = self.router.route(
                        str(args.get("query", "")),
                        top_k=int(args.get("topK", 5)),
                        allowed_connectors=self.connectors,
                        denied_connectors=self.denied_connectors,
                    )
                    return {"jsonrpc": "2.0", "id": req_id, "result": {"content": [{"type": "text", "text": json.dumps(res)}]}}
                target = str(args.get("tool", "")) if name == "omega_connectors_execute" else name
                t_args = dict(args.get("arguments") or {}) if name == "omega_connectors_execute" else args
                tool = self.catalog.get_tool(target)
                if tool is None:
                    raise KeyError(f"Unknown tool: {target}")
                if tool["connectorSlug"] in self.denied_connectors:
                    raise ConnectorSecurityError("CONNECTOR_DENIED", f"Connector {tool['connectorSlug']} denied")
                if self.connectors is not None and tool["connectorSlug"] not in self.connectors:
                    raise ConnectorSecurityError("CONNECTOR_NOT_ALLOWED", f"Connector {tool['connectorSlug']} outside scope")
                if tool.get("destructive") and not self.allow_destructive:
                    raise ConnectorSecurityError("APPROVAL_REQUIRED", f"Destructive tool {target} requires approval")
                auth = self.vault.resolve_material(self.tenant_id, tool["connectorSlug"])
                out = self.catalog.execute_tool(target, t_args, auth=auth, dry_run=self.dry_run)
                return {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {"content": [{"type": "text", "text": self.vault.redact_secrets(json.dumps(out))}]},
                }
            return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": f"Method not found: {method}"}}
        except Exception as exc:
            return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32000, "message": self.vault.redact_secrets(str(exc))}}


@dataclass
class ConnectorClient:
    catalog: ConnectorCatalog = field(default_factory=lambda: get_connector_catalog())
    router: DynamicToolRouter = field(init=False)
    vault: TenantAuthVault = field(default_factory=TenantAuthVault)

    def __post_init__(self) -> None:
        self.router = DynamicToolRouter(self.catalog)

    def stats(self) -> Dict[str, Any]:
        return self.catalog.stats()

    def route_tools(self, query: str, **kwargs: Any) -> Dict[str, Any]:
        return self.router.route(query, **kwargs)

    def execute(self, tenant_id: str, full_name: str, args: Mapping[str, Any], **kwargs: Any) -> Dict[str, Any]:
        slug = full_name.split(".")[0]
        auth = self.vault.resolve_material(tenant_id, slug)
        return self.catalog.execute_tool(full_name, args, auth=auth, **kwargs)

    def create_virtual_mcp(self, tenant_id: str, **kwargs: Any) -> VirtualMcpSession:
        return VirtualMcpSession(tenant_id, catalog=self.catalog, router=self.router, vault=self.vault, **kwargs)


_DEFAULT_CATALOG: Optional[ConnectorCatalog] = None


def get_connector_catalog() -> ConnectorCatalog:
    global _DEFAULT_CATALOG
    if _DEFAULT_CATALOG is None:
        _DEFAULT_CATALOG = ConnectorCatalog()
    return _DEFAULT_CATALOG


def create_connector_client(*, master_key_hex: Optional[str] = None) -> ConnectorClient:
    return ConnectorClient(
        catalog=get_connector_catalog(),
        vault=TenantAuthVault(master_key_hex=master_key_hex),
    )
