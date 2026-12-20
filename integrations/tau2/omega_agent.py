#!/usr/bin/env python3
"""
Unified Pure Single-Model Omega Policy-Verified Agent Harness (100% General-Purpose).

Works identically across standard tool environments (Airline, Retail, Telecom) AND
knowledge-base environments (Banking Knowledge, auto-detected via `kb_index` / KB tools):
  1. 100% domain-agnostic Governance Protocol (`OMEGA_UNIVERSAL_GOVERNANCE`).
  2. Deterministic 0ms Contract, JSON Schema, Unlocked-Tool-Spec, ID-Grounding,
     Temporal-Sanity, State-Transition (frozen-before-close), Verification-Log,
     Read-Before-Act KB Gate, & Write-Idempotency Guards.
  3. Zero-mutation Deterministic Fact Sheet & Compiled Cross-Cutting Policy Attachment
     (100% KV-cache prefix stability; `sim.messages` remains completely unmodified).
  4. Strictly Pure Single-Model Verbatim-Evidence-Grounded Pre-Write Auditor (same model
     as primary agent; adaptive `high` effort on complex writes/transfers; ungrounded blocks
     fail-open; retry-exhausted blocked mutations never fail-open).
  5. Selective Verbatim-Evidence-Grounded Pre-Reply Auditor on fixed-tool environments +
     0ms deterministic un-granted discoverable user-tool guard on KB environments.
"""

from __future__ import annotations

import collections
import json
import re
from typing import Any, Callable, Dict, List, Optional, Set, Tuple

import jsonschema

import fact_engine as fe
import llm_router
import verdict_utils as vu
from kb_compiler import StructuralPolicyCompiler
from omega_protocol import (
    OMEGA_UNIVERSAL_GOVERNANCE,
    PRE_REPLY_AUDITOR,
    PRE_WRITE_AUDITOR,
)
from tau2.agent.llm_agent import LLMAgent, LLMAgentState
from tau2.data_model.message import (
    APICompatibleMessage,
    AssistantMessage,
    Message,
    MultiToolMessage,
    ToolCall,
    ToolMessage,
    UserMessage,
)
from tau2.environment.tool import Tool
from tau2.environment.toolkit import ToolType

CALC_TOOL_NAMES = {"calculate_date_difference", "add_days_to_date", "calculate"}
KB_TOOL_NAMES = {
    "KB_search",
    "grep",
    "KB_search_bm25",
    "KB_search_dense",
    "KB_search_hybrid",
    "KB_browse_catalog",
    "KB_get_documents",
    "KB_grep",
    "shell",
}
READONLY_DISCOVERABLE_PREFIXES = (
    "get_",
    "check_",
    "list_",
    "view_",
    "lookup_",
    "fetch_",
    "retrieve_",
    "find_",
    "read_",
    "inspect_",
    "query_",
)


def _is_readonly_discoverable_name(tool_name: str) -> bool:
    low = (tool_name or "").strip().lower()
    return any(low.startswith(p) for p in READONLY_DISCOVERABLE_PREFIXES)


class OmegaPolicyVerifiedAgent(LLMAgent):
    """Strictly pure single-model Omega Policy-Verified Agent wrapping tau2 LLMAgent."""

    def __init__(
        self,
        tools: List[Tool],
        domain_policy: str,
        llm: str,
        tool_types: Dict[str, ToolType],
        generate_fn: Callable[..., AssistantMessage],
        record_telem_fn: Callable[[str, Dict[str, Any]], None],
        get_telem_fn: Callable[[], Optional[Dict[str, Any]]],
        kb_index: Optional[Any] = None,
        llm_args: Optional[dict] = None,
        verifier_reasoning_effort: Optional[str] = "high",
        enable_kb_prereply: bool = False,
        max_blocks_per_sig: int = 1,
        max_blocks_per_turn: int = 2,
        max_blocks_per_episode: int = 4,
        max_prereply_refutes: int = 2,
    ):
        super().__init__(
            tools=tools,
            domain_policy=domain_policy,
            llm=llm,
            llm_args=llm_args or {},
        )
        # Strictly pure single-model invariant
        self._verifier_model = llm
        self._verifier_reasoning_effort = verifier_reasoning_effort
        self._generate_fn = generate_fn
        self._record_telem_fn = record_telem_fn
        self._get_telem_fn = get_telem_fn
        self._kb_index = kb_index
        self._enable_kb_prereply = enable_kb_prereply

        self._tool_map: Dict[str, Tool] = {t.name: t for t in tools}
        self._tool_schemas: Dict[str, Dict[str, Any]] = {t.name: t.openai_schema for t in tools}
        self._has_kb_tools: bool = bool(kb_index is not None or (set(self._tool_map.keys()) & KB_TOOL_NAMES))

        self._kb_catalog_text: str = kb_index.render_compact_catalog() if kb_index is not None else ""
        self._kb_internal_sops_text: str = kb_index.render_internal_sops() if kb_index is not None else ""
        self._kb_user_tools: Dict[str, Dict[str, str]] = (
            self._extract_kb_user_tools(kb_index) if kb_index is not None else {}
        )

        self._mutating_tools: Set[str] = {
            name for name, kind in tool_types.items() if kind == ToolType.WRITE
        }
        for special_mut in (
            "log_verification",
            "change_user_email",
            "transfer_to_human_agents",
            "unlock_discoverable_agent_tool",
            "call_discoverable_agent_tool",
            "give_discoverable_user_tool",
        ):
            if special_mut in self._tool_map:
                self._mutating_tools.add(special_mut)

        self._prewrite_skip_tools: Set[str] = {"log_verification", "unlock_discoverable_agent_tool"}
        self._kb_gated_tools: Set[str] = {
            t for t in self._mutating_tools if t != "log_verification"
        }

        self._max_blocks_per_sig = max_blocks_per_sig
        self._max_blocks_per_turn = 1 if self._has_kb_tools else max_blocks_per_turn
        self._max_blocks_per_episode = max_blocks_per_episode
        self._max_prereply_refutes = max_prereply_refutes

        self._blocks_by_sig: Dict[str, int] = {}
        self._blocks_episode: int = 0
        self._prereply_refutes: int = 0
        self._kb_gate_fired: bool = False
        self._kb_tool_calls_count: int = 0

        self._executed_writes: Set[str] = set()
        self._turn_executed_writes: Set[str] = set()
        self._episode_writes_log: List[Tuple[str, str]] = []
        self._turn_mutating_calls: List[str] = []
        self._tool_call_id_to_name: Dict[str, str] = {}

        self._unlocked_agent_tools: Set[str] = set()
        self._unlocked_tool_docs: Dict[str, str] = {}
        self._unlocked_tool_specs: Dict[str, Dict[str, Dict[str, Any]]] = {}
        self._given_user_tools: Set[str] = set()
        self._verified_users: Set[str] = set()
        self._dynamic_attached_cc_ids: Set[str] = set()
        self._retrieved_kb_doc_ids: List[str] = []
        self._retrieved_kb_doc_id_set: Set[str] = set()
        self._retrieved_kb_raw_text: List[str] = []
        self._observed_current_time: Optional[str] = None
        self._observed_user_records_text: str = ""
        self._frozen_entity_ids: Set[str] = set()
        self._user_tool_call_counts: collections.Counter = collections.Counter()
        self.governance_log: List[Dict[str, Any]] = []

    @property
    def system_prompt(self) -> str:
        base = super().system_prompt
        if self._kb_index is not None:
            return (
                f"{base}\n\n{OMEGA_UNIVERSAL_GOVERNANCE}\n\n"
                f"<omega_kb_catalog>\n{self._kb_catalog_text}\n</omega_kb_catalog>\n\n"
                f"<omega_internal_sops>\n{self._kb_internal_sops_text}\n</omega_internal_sops>"
            )
        return f"{base}\n\n{OMEGA_UNIVERSAL_GOVERNANCE}"

    @staticmethod
    def _extract_kb_user_tools(kb_index: Any) -> Dict[str, Dict[str, str]]:
        agent_only: Set[str] = set()
        user_tools: Dict[str, Dict[str, str]] = {}
        meta_tools = {
            "give_discoverable_user_tool",
            "call_discoverable_user_tool",
            "unlock_discoverable_agent_tool",
            "call_discoverable_agent_tool",
        }
        for d in kb_index.docs:
            txt = d.content or ""
            for m in re.finditer(r"`([a-z][a-z0-9]*_[a-z0-9_]+)(?:\(([^)\n]*)\))?`", txt):
                tn = m.group(1)
                sig_raw = (m.group(2) or "").strip()
                if tn in meta_tools:
                    continue
                ctx = txt[max(0, m.start() - 160) : m.end() + 80].lower()
                if any(
                    k in ctx
                    for k in (
                        "tool to provide to the user",
                        "give_discoverable_user_tool",
                        "discovered tool:",
                        "user-callable tool",
                        "have the user call",
                        "have the user run",
                        "instruct the customer to use",
                    )
                ):
                    params: Dict[str, str] = {}
                    if sig_raw:
                        for part in sig_raw.split(","):
                            part = part.strip()
                            if not part:
                                continue
                            if ":" in part:
                                pname, ptype = part.split(":", 1)
                                pname = pname.strip()
                                ptype = ptype.split("=", 1)[0].strip()
                            else:
                                pname = part.split("=", 1)[0].strip()
                                ptype = ""
                            if re.match(r"^[a-z][a-z0-9_]*$", pname):
                                params[pname] = ptype
                    if tn not in user_tools or (params and not user_tools[tn]):
                        user_tools[tn] = params
                elif any(
                    k in ctx
                    for k in (
                        "unlock_discoverable_agent_tool",
                        "call_discoverable_agent_tool",
                        "unlock the internal",
                        "agent tool",
                    )
                ):
                    agent_only.add(tn)
        for at in agent_only:
            user_tools.pop(at, None)
        return user_tools

    def _is_mutating_call(self, tc: ToolCall) -> bool:
        if tc.name not in self._mutating_tools:
            return False
        if tc.name == "call_discoverable_agent_tool":
            sub_name = str(
                (tc.arguments or {}).get("agent_tool_name")
                or (tc.arguments or {}).get("discoverable_tool_name")
                or ""
            )
            if _is_readonly_discoverable_name(sub_name):
                return False
        return True

    def _should_prewrite_audit(self, tc: ToolCall) -> bool:
        if tc.name in self._prewrite_skip_tools:
            return False
        return self._is_mutating_call(tc)

    def _enrich_tool_message_once(self, tm: ToolMessage) -> ToolMessage:
        tname = self._tool_call_id_to_name.get(tm.id, "")
        content = tm.content or ""
        if not content or tm.error or tname in KB_TOOL_NAMES or tname in CALC_TOOL_NAMES:
            return tm

        # Dynamic compiled cross-cutting policy attachment on tool unlock / user-tool grant
        if self._kb_index is not None:
            target_tool = ""
            if tname == "unlock_discoverable_agent_tool" and content.startswith("Tool unlocked: "):
                target_tool = content.splitlines()[0].replace("Tool unlocked: ", "").strip()
            elif tname == "give_discoverable_user_tool" and content.startswith("Tool given to user: "):
                target_tool = content.splitlines()[0].replace("Tool given to user: ", "").strip()
            if target_tool:
                exclude = self._retrieved_kb_doc_id_set | self._dynamic_attached_cc_ids
                cc_docs = self._kb_index.policy_compiler.resolve_tool_policy_pack(
                    target_tool, content, exclude_ids=exclude, include_internal=False, max_docs=3, max_chars=7500
                )
                if not cc_docs:
                    return tm
                blocks: List[str] = [
                    f"\n\n=== COMPILED CROSS-CUTTING POLICY ATTACHMENTS FOR `{target_tool}` ({len(cc_docs)} unread doc(s)) ==="
                ]
                for d in cc_docs:
                    self._dynamic_attached_cc_ids.add(d.doc_id)
                    if d.doc_id not in self._retrieved_kb_doc_id_set:
                        self._retrieved_kb_doc_id_set.add(d.doc_id)
                        self._retrieved_kb_doc_ids.append(d.doc_id)
                    blocks.append(f"--- {d.doc_id} | {d.title} ---\n{d.content}")
                return ToolMessage(id=tm.id, role=tm.role, content=content + "\n".join(blocks), error=tm.error)

        # Deterministic Python summary table for large structured JSON / Record-ID payloads
        if len(content) >= 700 and (
            content.lstrip().startswith("{")
            or content.lstrip().startswith("[")
            or "Record ID:" in content
        ):
            summary = fe.build_deterministic_fact_sheet(
                [(tname or "tool", content)],
                policy_text=self.domain_policy,
                observed_current_time=self._observed_current_time,
                max_chars=4200 if self._kb_index is not None else 2800,
            )
            if summary:
                return ToolMessage(
                    id=tm.id,
                    role=tm.role,
                    content=f"{content}\n\n=== DETERMINISTIC PYTHON SUMMARY ===\n{summary}",
                    error=tm.error,
                )
        return tm

    def _index_observed_messages(
        self, messages: List[APICompatibleMessage]
    ) -> Tuple[List[Tuple[str, str]], str]:
        tool_outputs: List[Tuple[str, str]] = []
        corpus_parts: List[str] = []
        self._kb_tool_calls_count = 0
        self._frozen_entity_ids = set()
        self._user_tool_call_counts = collections.Counter()

        for m in messages:
            if isinstance(m, UserMessage):
                if m.content:
                    corpus_parts.append(m.content)
                if m.is_tool_call():
                    for tc in m.tool_calls:
                        self._tool_call_id_to_name[tc.id] = f"user:{tc.name}"
                        self._user_tool_call_counts[tc.name] += 1
            elif isinstance(m, AssistantMessage) and m.is_tool_call():
                for tc in m.tool_calls:
                    self._tool_call_id_to_name[tc.id] = tc.name
                    if tc.name in KB_TOOL_NAMES:
                        self._kb_tool_calls_count += 1
                    eff_name = (
                        str(tc.arguments.get("agent_tool_name") or tc.name)
                        if tc.name == "call_discoverable_agent_tool"
                        else tc.name
                    ).lower()
                    if any(k in eff_name for k in ("freeze", "close")):
                        eff_args = (
                            vu.safe_parse_args(tc.arguments.get("arguments"))
                            if tc.name == "call_discoverable_agent_tool"
                            else (tc.arguments or {})
                        )
                        if isinstance(eff_args, dict):
                            for id_key in ("card_id", "account_id", "id"):
                                eid = eff_args.get(id_key)
                                if isinstance(eid, str) and eid:
                                    if "unfreeze" in eff_name or "close" in eff_name:
                                        self._frozen_entity_ids.discard(eid)
                                    elif "freeze" in eff_name:
                                        self._frozen_entity_ids.add(eid)
            elif isinstance(m, ToolMessage):
                tname = self._tool_call_id_to_name.get(m.id, "")
                content = m.content or ""
                if tname in KB_TOOL_NAMES:
                    if content not in self._retrieved_kb_raw_text:
                        self._retrieved_kb_raw_text.append(content)
                    if self._kb_index is not None:
                        for did in re.findall(r"\bdoc_[a-z0-9_()+\-]+_\d{3}\b", content):
                            if did in self._kb_index.id_to_doc and did not in self._retrieved_kb_doc_id_set:
                                idoc = self._kb_index.id_to_doc[did]
                                snippet = (idoc.content or "")[:80].strip()
                                if snippet and snippet in content:
                                    self._retrieved_kb_doc_id_set.add(did)
                                    self._retrieved_kb_doc_ids.append(did)
                else:
                    tool_outputs.append((tname or "tool", content))
                    corpus_parts.append(content)
                    if tname == "unlock_discoverable_agent_tool" and content.startswith("Tool unlocked: "):
                        unlocked = content.splitlines()[0].replace("Tool unlocked: ", "").strip()
                        if unlocked:
                            self._unlocked_agent_tools.add(unlocked)
                            base_spec = content.split("\n\n=== COMPILED CROSS-CUTTING POLICY ATTACHMENTS", 1)[0]
                            self._unlocked_tool_docs[unlocked] = base_spec
                            if unlocked not in self._unlocked_tool_specs:
                                self._unlocked_tool_specs[unlocked] = (
                                    StructuralPolicyCompiler.parse_unlocked_tool_spec(base_spec)
                                )
                    elif tname == "get_current_time":
                        tm = re.search(r"(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\s+[A-Z]+)", content)
                        if tm:
                            self._observed_current_time = tm.group(1)
                    elif tname.startswith("get_user_information_by_"):
                        if content and content not in self._observed_user_records_text:
                            self._observed_user_records_text += "\n" + content
                    if "FROZEN" in content and "unfreeze" not in tname.lower() and not m.error:
                        for m_json in re.finditer(
                            r'"(?:card_id|account_id|id)"\s*:\s*"([^"]+)"[^\}]{0,400}"status"\s*:\s*"FROZEN"',
                            content,
                            re.S,
                        ):
                            self._frozen_entity_ids.add(m_json.group(1))
                        for m_txt in re.finditer(
                            r"Record ID:\s*([^\s\n]+)(?:.(?!Record ID:)){0,400}\bstatus:\s*FROZEN\b",
                            content,
                            re.S | re.I,
                        ):
                            self._frozen_entity_ids.add(m_txt.group(1))
        return tool_outputs, "\n".join(corpus_parts)

    def _tool_name_grounded_in_kb(self, tool_name: str) -> bool:
        if not tool_name:
            return False
        if self._kb_internal_sops_text and tool_name in self._kb_internal_sops_text:
            return True
        return any(tool_name in txt for txt in self._retrieved_kb_raw_text)

    def _validate_tool_contract(
        self, tc: ToolCall, observed_corpus: str
    ) -> Tuple[Optional[str], str]:
        if tc.name not in self._tool_map:
            valid_names = ", ".join(sorted(self._tool_map.keys()))
            return f"Unknown tool `{tc.name}`. Valid tools: {valid_names}", "schema"

        schema = (self._tool_schemas[tc.name].get("function") or {}).get("parameters") or {}
        if schema:
            props = schema.get("properties")
            if isinstance(props, dict) and isinstance(tc.arguments, dict):
                unknown = [k for k in tc.arguments.keys() if k not in props]
                if unknown:
                    return (
                        f"Unknown argument(s) for `{tc.name}`: {unknown}. Allowed: {sorted(props.keys())}",
                        "schema",
                    )
            validator = jsonschema.Draft7Validator(schema)
            errs = list(validator.iter_errors(tc.arguments))
            if errs:
                msgs = "; ".join(
                    f"{'.'.join(str(p) for p in e.path) or 'input'}: {e.message}"
                    for e in errs[:4]
                )
                return f"Schema validation failed for `{tc.name}`: {msgs}", "schema"

        # Mandatory Read-Before-Act KB Gate
        if (
            self._has_kb_tools
            and tc.name in self._kb_gated_tools
            and self._kb_tool_calls_count == 0
            and not self._kb_gate_fired
        ):
            self._kb_gate_fired = True
            return (
                "READ-BEFORE-ACT KB GATE: You have executed 0 Knowledge Base retrieval calls so far. "
                "Query the knowledge base first to retrieve governing specifications, cross-cutting policy rules, "
                "active notices, and exact procedure docs before executing mutations or transfers.",
                "kb_gate",
            )

        if tc.name == "unlock_discoverable_agent_tool" and self._kb_index is not None:
            tname = str(tc.arguments.get("agent_tool_name") or "").strip()
            if not self._tool_name_grounded_in_kb(tname):
                return (
                    f"Discoverable agent tool `{tname}` has NOT appeared in any retrieved KB document. "
                    "Search the KB to verify the exact tool name and governing procedure first.",
                    "kb_grounding",
                )

        if tc.name == "give_discoverable_user_tool" and self._kb_index is not None:
            tname = str(tc.arguments.get("discoverable_tool_name") or "").strip()
            raw_args = tc.arguments.get("arguments", "{}")
            try:
                parsed = json.loads(raw_args) if isinstance(raw_args, str) else raw_args
                if not isinstance(parsed, dict):
                    return "`arguments` for `give_discoverable_user_tool` must be a JSON object string.", "schema"
            except Exception as e:
                return f"Invalid JSON in `give_discoverable_user_tool.arguments`: {e}", "schema"
            if not self._tool_name_grounded_in_kb(tname):
                return f"Discoverable user tool `{tname}` has NOT appeared in any retrieved KB document.", "kb_grounding"
            if tname in self._given_user_tools:
                return (
                    f"Discoverable user tool `{tname}` was ALREADY granted earlier. "
                    "Do NOT call `give_discoverable_user_tool` again — instruct the customer with exact arguments.",
                    "schema",
                )
            if tname in self._kb_user_tools and self._kb_user_tools[tname]:
                kb_params = self._kb_user_tools[tname]
                for k, v in parsed.items():
                    if k not in kb_params:
                        return f"Unexpected argument `{k}` for `{tname}`. Allowed per KB: {sorted(kb_params.keys())}.", "schema"
                    ann = kb_params[k].lower()
                    if ("float" in ann or "int" in ann or "number" in ann) and isinstance(v, str):
                        return f"Argument `{k}` for `{tname}` must be a JSON number, got {v!r}.", "schema"

        if tc.name == "call_discoverable_agent_tool":
            tname = str(tc.arguments.get("agent_tool_name") or "").strip()
            raw_args = tc.arguments.get("arguments", "{}")
            try:
                parsed = json.loads(raw_args) if isinstance(raw_args, str) else raw_args
                if not isinstance(parsed, dict):
                    return "`arguments` for `call_discoverable_agent_tool` must be a JSON object string.", "schema"
            except Exception as e:
                return f"Invalid JSON in `call_discoverable_agent_tool.arguments`: {e}", "schema"
            if self._kb_index is not None and tname not in self._unlocked_agent_tools:
                return (
                    f"Discoverable tool `{tname}` has not been unlocked yet. "
                    f"Call `unlock_discoverable_agent_tool(agent_tool_name=\"{tname}\")` first.",
                    "schema",
                )
            if isinstance(parsed, dict) and isinstance(parsed.get("account_class"), str):
                ac = parsed["account_class"]
                if re.search(r"\((?:savings|checking|personal|business)\)", ac, re.IGNORECASE):
                    clean_ac = re.sub(
                        r"\s*\((?:savings|checking|personal|business)\)", "", ac, flags=re.IGNORECASE
                    ).strip()
                    return (
                        f"`account_class` (`{ac}`) contains a catalog disambiguator suffix. "
                        f"Pass the official class name (`{clean_ac}`) instead.",
                        "schema",
                    )
            if isinstance(parsed, dict) and tname in self._unlocked_tool_specs:
                for pname, pmeta in self._unlocked_tool_specs[tname].items():
                    if pmeta["required"] and (pname not in parsed or parsed[pname] is None):
                        return f"Missing required argument `{pname}` for `{tname}` (per unlocked tool spec).", "schema"
                    if pname in parsed and parsed[pname] is not None:
                        val = parsed[pname]
                        ptype = pmeta["type"]
                        if ptype in ("number", "integer") and (isinstance(val, bool) or isinstance(val, str)):
                            return f"Argument `{pname}` for `{tname}` must be a JSON {ptype}, got {val!r}.", "schema"
                        if ptype == "boolean" and not isinstance(val, bool):
                            return f"Argument `{pname}` for `{tname}` must be a JSON boolean, got {val!r}.", "schema"
                        if pmeta["enums"] and isinstance(val, str) and val not in pmeta["enums"]:
                            return f"Invalid enum `{val}` for `{tname}.{pname}`. Must be one of: {pmeta['enums']}.", "schema"
                        if (
                            isinstance(val, str)
                            and self._observed_current_time
                            and re.search(r"(?:discovery|noticed|transaction|purchase|issue)_date$", pname)
                        ):
                            today_dt = fe.parse_date_any(self._observed_current_time)
                            val_dt = fe.parse_date_any(val)
                            if today_dt is not None and val_dt is not None and val_dt > today_dt:
                                return (
                                    f"Argument `{pname}` (`{val}`) is in the future vs current system date "
                                    f"`{today_dt.strftime('%m/%d/%Y')}`.",
                                    "schema",
                                )
            if isinstance(parsed, dict) and "close" in tname.lower() and self._frozen_entity_ids:
                for id_key in ("card_id", "account_id", "id"):
                    eid = parsed.get(id_key)
                    if isinstance(eid, str) and eid in self._frozen_entity_ids:
                        return f"Entity `{eid}` is currently `FROZEN`. Unfreeze `{eid}` before calling `{tname}`.", "schema"
            if not _is_readonly_discoverable_name(tname) and isinstance(parsed, dict):
                id_err = fe.check_id_grounding(tname, parsed, observed_corpus)
                if id_err:
                    return id_err, "id_grounding"

        elif tc.name == "log_verification" and self._kb_index is not None:
            if not self._observed_current_time:
                return "Call `get_current_time()` before `log_verification` so `time_verified` uses the exact timestamp.", "schema"
            tv = str(tc.arguments.get("time_verified") or "").strip()
            if tv != self._observed_current_time:
                return f"`time_verified` (`{tv}`) must match `get_current_time()` verbatim (`{self._observed_current_time}`).", "schema"
            id_fields = ("user_id", "name", "email", "phone_number", "date_of_birth", "address")
            id_vals = [str(tc.arguments.get(f) or "").strip() for f in id_fields]
            is_kb_bypass = (
                len(set(id_vals)) == 1
                and bool(id_vals[0])
                and (
                    (self._kb_internal_sops_text and id_vals[0] in self._kb_internal_sops_text)
                    or any(id_vals[0] in txt for txt in self._retrieved_kb_raw_text)
                )
            )
            if not is_kb_bypass:
                if not self._observed_user_records_text:
                    return "Look up the user record via `get_user_information_by_*` before calling `log_verification`.", "schema"
                for field, val in zip(id_fields, id_vals):
                    if val and val not in self._observed_user_records_text:
                        return f"`log_verification.{field}` (`{val}`) does not match observed user DB record verbatim.", "schema"

        elif self._is_mutating_call(tc) and tc.name not in ("transfer_to_human_agents", "give_discoverable_user_tool"):
            id_err = fe.check_id_grounding(tc.name, tc.arguments, observed_corpus)
            if id_err:
                return id_err, "id_grounding"

        return None, ""

    def _format_evidence_standard(self, messages: List[APICompatibleMessage], max_chars: int = 44000) -> str:
        lines: List[str] = []
        turn_i = 0
        for m in messages:
            if isinstance(m, UserMessage):
                turn_i += 1
                u_parts = []
                if m.content:
                    u_parts.append(m.content[:2000])
                if m.is_tool_call():
                    u_calls = ", ".join(f"{c.name}({vu.canonical_json(c.arguments)[:300]})" for c in m.tool_calls)
                    u_parts.append(f"[user_tool_calls: {u_calls}]")
                if u_parts:
                    lines.append(f"[USER TURN #{turn_i}]: {' '.join(u_parts)}")
            elif isinstance(m, AssistantMessage):
                parts = []
                if m.content:
                    parts.append(m.content[:1500])
                if m.is_tool_call():
                    calls = ", ".join(f"{c.name}({vu.canonical_json(c.arguments)[:500]})" for c in m.tool_calls)
                    parts.append(f"[calls: {calls}]")
                if parts:
                    lines.append(f"[ASSISTANT]: {' '.join(parts)}")
            elif isinstance(m, ToolMessage):
                tname = self._tool_call_id_to_name.get(m.id, "tool")
                lines.append(f"[TOOL {tname} ({m.id})]: {(m.content or '')[:10000]}")
        joined = "\n".join(lines)
        if len(joined) <= max_chars:
            return joined
        head = int(max_chars * 0.35)
        tail = max_chars - head - 36
        return f"{joined[:head]}\n...[earlier turns omitted]...\n{joined[-tail:]}"

    def _format_evidence_kb(
        self,
        messages: List[APICompatibleMessage],
        kb_budget: int = 28000,
        db_budget: int = 16000,
        conv_budget: int = 16000,
    ) -> Tuple[str, str, str]:
        assert self._kb_index is not None
        internal_ids = [did for did in self._retrieved_kb_doc_ids if self._kb_index.id_to_doc[did].is_internal]
        other_ids = [did for did in self._retrieved_kb_doc_ids if not self._kb_index.id_to_doc[did].is_internal]
        ordered_ids = internal_ids + list(reversed(other_ids))
        kb_parts: List[str] = []
        kb_used = 0
        for did in ordered_ids:
            idoc = self._kb_index.id_to_doc[did]
            block = f"--- {idoc.doc_id} | {idoc.title} ---\n{idoc.content}\n"
            if kb_used + len(block) > kb_budget and kb_parts:
                continue
            kb_parts.append(block)
            kb_used += len(block)
        kb_str = "\n".join(kb_parts) if kb_parts else "(No KB documents retrieved yet)"

        db_lines: List[str] = []
        conv_lines: List[str] = []
        turn_i = 0
        for m in messages:
            if isinstance(m, UserMessage):
                turn_i += 1
                u_parts = []
                if m.content:
                    u_parts.append(m.content[:2000])
                if m.is_tool_call():
                    u_calls = ", ".join(f"{c.name}({vu.canonical_json(c.arguments)[:300]})" for c in m.tool_calls)
                    u_parts.append(f"[user_tool_calls: {u_calls}]")
                if u_parts:
                    conv_lines.append(f"[USER TURN #{turn_i}]: {' '.join(u_parts)}")
            elif isinstance(m, AssistantMessage):
                parts = []
                if m.content:
                    parts.append(m.content[:1500])
                if m.is_tool_call():
                    call_strs = [
                        f"{c.name}(...)" if c.name in KB_TOOL_NAMES else f"{c.name}({vu.canonical_json(c.arguments)[:450]})"
                        for c in m.tool_calls
                    ]
                    parts.append(f"[calls: {', '.join(call_strs)}]")
                if parts:
                    conv_lines.append(f"[ASSISTANT]: {' '.join(parts)}")
            elif isinstance(m, ToolMessage):
                tname = self._tool_call_id_to_name.get(m.id, "tool")
                if tname not in KB_TOOL_NAMES:
                    db_lines.append(f"[{tname} ({m.id})]: {(m.content or '')[:5500]}")

        db_str = "\n".join(db_lines) if db_lines else "(No DB or account tools called yet)"
        if len(db_str) > db_budget:
            db_str = db_str[: int(db_budget * 0.4)] + "\n...[truncated]...\n" + db_str[-int(db_budget * 0.58) :]
        conv_str = "\n".join(conv_lines)
        if len(conv_str) > conv_budget:
            conv_str = conv_str[: int(conv_budget * 0.4)] + "\n...[earlier turns omitted]...\n" + conv_str[-int(conv_budget * 0.58) :]
        return kb_str, db_str, conv_str

    def _format_session_ledger(self) -> str:
        parts: List[str] = []
        if not self._episode_writes_log:
            parts.append("(No agent state-changing actions executed yet in this session)")
        else:
            by_t = collections.Counter(t for t, _ in self._episode_writes_log)
            lines = [f"  - {t}: {cnt} executed" for t, cnt in sorted(by_t.items())]
            recent = [f"  {i}. {t}: {a[:240]}" for i, (t, a) in enumerate(self._episode_writes_log[-16:], 1)]
            parts.append("Agent write counts:\n" + "\n".join(lines) + "\nRecent agent writes:\n" + "\n".join(recent))
        if self._user_tool_call_counts:
            u_lines = [f"  - {t}: {cnt} executed by user" for t, cnt in sorted(self._user_tool_call_counts.items())]
            parts.append("USER TOOL CALLS EXECUTED (exact deterministic counts):\n" + "\n".join(u_lines))
        return "\n".join(parts)

    def _prewrite_audit(
        self, tc: ToolCall, history: List[APICompatibleMessage], fact_sheet: str
    ) -> Tuple[bool, str]:
        sig = f"{tc.name}:{vu.canonical_json(tc.arguments)}"
        if self._blocks_episode >= self._max_blocks_per_episode:
            return True, "episode block cap reached"
        if self._blocks_by_sig.get(sig, 0) >= self._max_blocks_per_sig:
            return True, "signature block cap reached"

        schema_json = json.dumps(self._tool_schemas.get(tc.name, {}), indent=2)[:3500]
        fact_block = f"=== DETERMINISTIC FACT SHEET ===\n{fact_sheet}\n\n" if fact_sheet else ""
        supp_docs: List[Any] = []
        cc_pack: List[Any] = []
        gov_docs: List[Any] = []

        if self._kb_index is not None:
            kb_str, db_str, conv_str = self._format_evidence_kb(history)
            recent_user = " ".join(
                (m.content or "")[:400] for m in reversed(history) if isinstance(m, UserMessage) and m.content
            )[:900]
            supp_docs = self._kb_index.retrieve_verifier_supplement(
                f"{tc.name} {vu.canonical_json(tc.arguments)} {recent_user}",
                exclude_ids=self._retrieved_kb_doc_id_set,
                max_docs=4,
                max_chars=14000,
            )
            supp_str = (
                "\n".join(f"--- [UNREAD BY AGENT] {d.doc_id} | {d.title} ---\n{d.content}\n" for d in supp_docs)
                if supp_docs
                else "(No additional unread KB docs matched.)"
            )
            inner_spec_block = governing_kb_block = parsed_args_block = ""
            sub_name = ""
            if tc.name == "call_discoverable_agent_tool":
                sub_name = str(tc.arguments.get("agent_tool_name") or "").strip()
                if sub_name and sub_name in self._unlocked_tool_docs:
                    inner_spec_block = (
                        f"=== UNLOCKED TOOL SPECIFICATION ({sub_name}) [AUTHORITATIVE] ===\n"
                        f"{self._unlocked_tool_docs[sub_name][:4500]}\n\n"
                    )
                sub_parsed = vu.safe_parse_args(tc.arguments.get("arguments"))
                if sub_parsed:
                    parsed_args_block = (
                        f"=== PARSED INNER ARGUMENTS ({sub_name}) ===\n"
                        + "\n".join(f"  - {k} = {json.dumps(v, ensure_ascii=False)}" for k, v in sub_parsed.items())
                        + "\n\n"
                    )
            elif tc.name == "give_discoverable_user_tool":
                sub_name = str(tc.arguments.get("discoverable_tool_name") or "").strip()
                sub_parsed = vu.safe_parse_args(tc.arguments.get("arguments"))
                if sub_parsed:
                    parsed_args_block = (
                        f"=== PARSED USER TOOL ARGUMENTS ({sub_name}) ===\n"
                        + "\n".join(f"  - {k} = {json.dumps(v, ensure_ascii=False)}" for k, v in sub_parsed.items())
                        + "\n\n"
                    )
            gov_docs: List[Any] = []
            if sub_name:
                gov_docs = [d for d in self._kb_index.docs if sub_name in d.mentioned_tools][:4]
            elif tc.name == "transfer_to_human_agents":
                gov_docs = [
                    d for d in self._kb_index.internal_docs
                    if "transfer" in d.title.lower() or "escalat" in d.title.lower() or tc.name in (d.content or "")
                ][:4]
            else:
                gov_docs = [d for d in self._kb_index.internal_docs if tc.name in (d.content or "")][:3]
            if gov_docs:
                governing_kb_block = (
                    f"=== GOVERNING KB DOCS DEFINING `{sub_name or tc.name}` ===\n"
                    + "\n".join(f"--- {d.doc_id} | {d.title} ---\n{d.content[:5500]}\n" for d in gov_docs)
                    + "\n"
                )
            cc_target = sub_name or tc.name
            cc_spec = self._unlocked_tool_docs.get(sub_name, "") if sub_name else schema_json
            cc_pack = self._kb_index.policy_compiler.resolve_tool_policy_pack(
                cc_target, cc_spec, exclude_ids=set(), include_internal=False, max_docs=3, max_chars=9500
            )
            cc_block = (
                f"=== COMPILED CROSS-CUTTING POLICY DOCS FOR `{cc_target}` ({len(cc_pack)} docs) ===\n"
                + "\n".join(f"--- {d.doc_id} | {d.title} ---\n{d.content[:4800]}\n" for d in cc_pack)
                + "\n"
                if cc_pack
                else ""
            )
            user_content = (
                f"=== BASE SYSTEM POLICY ===\n{self.domain_policy[:10000]}\n\n"
                f"{self._kb_catalog_text}\n\n"
                f"{governing_kb_block}{cc_block}"
                f"=== RETRIEVED KB DOCUMENTS ({len(self._retrieved_kb_doc_ids)} docs) ===\n{kb_str}\n\n"
                f"=== ADDITIONAL RELEVANT UNREAD KB DOCS ({len(supp_docs)} docs) ===\n{supp_str}\n\n"
                f"{fact_block}"
                f"=== EXECUTED ACTIONS IN THIS SESSION ===\n{self._format_session_ledger()}\n\n"
                f"=== OBSERVED DB & TOOL OUTPUTS ===\n{db_str}\n\n"
                f"=== CONVERSATION HISTORY ===\n{conv_str}\n\n"
                f"=== TOOL SCHEMA ({tc.name}) ===\n{schema_json}\n\n"
                f"{inner_spec_block}{parsed_args_block}"
                f"=== PROPOSED STATE-CHANGING / TERMINAL TOOL CALL ===\n"
                f"{tc.name}({vu.canonical_json(tc.arguments)})\n\n"
                "Audit all 5 criteria strictly and end with `ALLOW` or `BLOCK: ...` (with verbatim `EVIDENCE:` if blocking)."
            )
            param_count = len(self._unlocked_tool_specs.get(sub_name, {})) if sub_name else len(tc.arguments or {})
            eff_effort = "high" if (param_count >= 5 or tc.name == "transfer_to_human_agents") else self._verifier_reasoning_effort
        else:
            evidence = self._format_evidence_standard(history)
            user_content = (
                f"=== SYSTEM POLICY ===\n{self.domain_policy[:24000]}\n\n"
                f"{fact_block}"
                f"=== EXECUTED WRITES IN THIS SESSION ===\n{self._format_session_ledger()}\n\n"
                f"=== TOOL SCHEMA ({tc.name}) ===\n{schema_json}\n\n"
                f"=== CONVERSATION & OBSERVED TOOL OUTPUTS ===\n{evidence}\n\n"
                f"=== PROPOSED STATE-CHANGING TOOL CALL ===\n"
                f"{tc.name}({vu.canonical_json(tc.arguments)})\n\n"
                "Audit all 5 criteria strictly and end with `ALLOW` or `BLOCK: ...` (with verbatim `EVIDENCE:` if blocking)."
            )
            eff_effort = self._verifier_reasoning_effort

        try:
            resp = llm_router.chat_completion(
                model=self._verifier_model,
                role="preWrite",
                messages=[
                    {"role": "system", "content": PRE_WRITE_AUDITOR},
                    {"role": "user", "content": user_content},
                ],
                temperature=0.0,
                max_tokens=4096,
                reasoning_effort=eff_effort,
                seed=self.llm_args.get("seed"),
            )
            self._record_telem_fn("preWrite", resp)
            verdict_text = resp["message"].get("content") or ""
            allowed, reason = vu.parse_prewrite_verdict(verdict_text)
            if not allowed:
                ok, grounded_quotes = vu.evidence_grounded(verdict_text, vu.norm_for_grounding(user_content), min_len=18)
                d = self._get_telem_fn()
                if not ok:
                    if d is not None:
                        d["prewrite_ungrounded_overrides"] += 1
                    self.governance_log.append(
                        {"type": "prewrite_override_ungrounded", "tool": tc.name, "reason": reason}
                    )
                    return True, "ungrounded block overridden"
                for sd in list(supp_docs) + list(cc_pack) + list(gov_docs if self._kb_index is not None else []):
                    nd = vu.norm_for_grounding(sd.content)
                    if any(vu.norm_for_grounding(q).strip(' ."\'')[:200] in nd for q in grounded_quotes):
                        reason += f"\n[Relevant governing KB doc {sd.doc_id} | {sd.title}]:\n{sd.content[:5000]}"
                        break
                self._blocks_by_sig[sig] = self._blocks_by_sig.get(sig, 0) + 1
                self._blocks_episode += 1
                if d is not None:
                    d["prewrite_blocks"] += 1
                self.governance_log.append(
                    {"type": "prewrite_block", "tool": tc.name, "reason": reason[:1500], "evidence": grounded_quotes[:2]}
                )
            return allowed, reason
        except llm_router.BudgetExceededError:
            raise
        except Exception as e:
            return True, f"verifier error fail-open: {e}"

    def _prereply_audit(
        self,
        proposed_reply: str,
        history: List[APICompatibleMessage],
        fact_sheet: str,
        trigger: str,
    ) -> Tuple[bool, str]:
        if self._prereply_refutes >= self._max_prereply_refutes:
            return True, "prereply cap reached"

        evidence = self._format_evidence_standard(history)
        fact_block = f"=== DETERMINISTIC FACT SHEET ===\n{fact_sheet}\n\n" if fact_sheet else ""
        turn_writes = (
            "\n".join(f"- {c}" for c in self._turn_mutating_calls)
            if self._turn_mutating_calls
            else "(no mutating tool calls executed in this customer turn)"
        )
        user_content = (
            f"=== SYSTEM POLICY ===\n{self.domain_policy[:24000]}\n\n"
            f"{fact_block}"
            f"=== EXECUTED WRITES IN THIS SESSION ===\n{self._format_session_ledger()}\n\n"
            f"=== MUTATING TOOL CALLS THIS TURN ===\n{turn_writes}\n\n"
            f"=== CONVERSATION & OBSERVED TOOL OUTPUTS ===\n{evidence}\n\n"
            f"=== AUDIT TRIGGER CLASS: {trigger} ===\n"
            f"=== AGENT'S DRAFT REPLY TO CUSTOMER ===\n{proposed_reply[:5000]}\n\n"
            "Audit carefully against the Deterministic Fact Sheet and Policy. End with `ACCEPT` or `REFUTE: ...` (with verbatim `EVIDENCE:` if refuting)."
        )
        try:
            eff = "medium" if self._verifier_reasoning_effort == "high" else self._verifier_reasoning_effort
            resp = llm_router.chat_completion(
                model=self._verifier_model,
                role="preReply",
                messages=[
                    {"role": "system", "content": PRE_REPLY_AUDITOR},
                    {"role": "user", "content": user_content},
                ],
                temperature=0.0,
                max_tokens=3072,
                reasoning_effort=eff,
                seed=self.llm_args.get("seed"),
            )
            self._record_telem_fn("preReply", resp)
            verdict_text = resp["message"].get("content") or ""
            accepted, reason = vu.parse_prereply_verdict(verdict_text)
            if not accepted:
                ok, quotes = vu.evidence_grounded(verdict_text, vu.norm_for_grounding(user_content), min_len=18)
                d = self._get_telem_fn()
                if not ok:
                    if d is not None:
                        d["prereply_ungrounded_overrides"] += 1
                    self.governance_log.append(
                        {"type": "prereply_override_ungrounded", "trigger": trigger, "reason": reason}
                    )
                    return True, "ungrounded refute overridden"
                self._prereply_refutes += 1
                if d is not None:
                    d["prereply_refutes"] += 1
                self.governance_log.append(
                    {"type": "prereply_refute", "trigger": trigger, "reason": reason[:1500], "evidence": quotes[:2]}
                )
            return accepted, reason
        except llm_router.BudgetExceededError:
            raise
        except Exception as e:
            return True, f"prereply error fail-open: {e}"

    def _generate_next_message(
        self, message: Any, state: LLMAgentState
    ) -> AssistantMessage:
        if isinstance(message, UserMessage) and message.is_audio:
            raise ValueError("User message cannot be audio.")
        if isinstance(message, UserMessage):
            self._turn_mutating_calls = []
            self._turn_executed_writes = set()

        # Index prior messages first so tool_call_id -> tool_name is populated before enriching incoming ToolMessages
        self._index_observed_messages(state.messages)
        if isinstance(message, MultiToolMessage):
            state.messages.extend(self._enrich_tool_message_once(tm) for tm in message.tool_messages)
        elif isinstance(message, ToolMessage):
            state.messages.append(self._enrich_tool_message_once(message))
        else:
            state.messages.append(message)

        tool_outputs, observed_corpus = self._index_observed_messages(state.messages)
        fact_sheet = fe.build_deterministic_fact_sheet(
            tool_outputs,
            policy_text=self.domain_policy,
            observed_current_time=self._observed_current_time,
        )

        working_messages: List[Message] = list(state.system_messages) + list(state.messages)
        turn_blocks = 0
        prereply_checked = False
        max_internal_retries = 3

        for attempt in range(max_internal_retries + 1):
            assistant_message = self._generate_fn(
                model=self.llm,
                tools=self.tools,
                messages=working_messages,
                call_name="agent_response",
                **self.llm_args,
            )

            if not assistant_message.is_tool_call():
                reply_txt = assistant_message.content or ""
                # Read-before-act KB gate on substantive replies when 0 KB calls ran
                if (
                    self._has_kb_tools
                    and self._kb_tool_calls_count == 0
                    and not self._kb_gate_fired
                    and not vu.is_pure_pii_request(reply_txt)
                    and (
                        vu.is_refusal_or_impossibility(reply_txt)
                        or vu.is_closing_offer(reply_txt)
                        or vu.agent_claims_state_change(reply_txt)
                    )
                    and attempt < max_internal_retries
                ):
                    self._kb_gate_fired = True
                    d = self._get_telem_fn()
                    if d is not None:
                        d["kb_gate_blocks"] += 1
                    self.governance_log.append({"type": "kb_gate_reply", "draft_preview": reply_txt[:200]})
                    working_messages.append(assistant_message)
                    working_messages.append(
                        UserMessage(
                            role="user",
                            content=(
                                "[OMEGA READ-BEFORE-ACT KB GATE]: You have executed 0 KB retrieval calls. "
                                "Before giving a substantive policy answer, recommendation, or refusal, query the KB "
                                "to verify all relevant product-family docs, active notices, and cross-cutting rules."
                            ),
                        )
                    )
                    continue

                if not prereply_checked and attempt < max_internal_retries:
                    # 0ms deterministic check for un-granted KB discoverable user tool
                    if self._kb_user_tools:
                        ungranted_ut = None
                        for ut in sorted(self._kb_user_tools.keys()):
                            if re.search(rf"\b{re.escape(ut)}\b", reply_txt) and ut not in self._given_user_tools:
                                ungranted_ut = ut
                                break
                        if ungranted_ut is not None:
                            prereply_checked = True
                            refutation = (
                                f"Your draft instructs the customer to use discoverable user tool `{ungranted_ut}`, "
                                f"but you have NOT called `give_discoverable_user_tool(discoverable_tool_name=\"{ungranted_ut}\")` yet. "
                                f"Grant `{ungranted_ut}` first before replying."
                            )
                            self._prereply_refutes += 1
                            d = self._get_telem_fn()
                            if d is not None:
                                d["prereply_refutes"] += 1
                            self.governance_log.append({"type": "prereply_det_user_tool", "reason": refutation})
                            working_messages.append(assistant_message)
                            working_messages.append(UserMessage(role="user", content=f"[OMEGA PRE-REPLY CHECK]: {refutation}"))
                            continue

                    # Selective LLM Pre-Reply Auditor on fixed-tool domains (or KB if explicitly enabled)
                    if self._kb_index is None or self._enable_kb_prereply:
                        trigger = vu.classify_reply_audit_trigger(
                            reply_txt,
                            has_mutating_calls_this_turn=bool(self._turn_mutating_calls),
                            has_tool_evidence=bool(tool_outputs),
                        )
                        if trigger is not None:
                            prereply_checked = True
                            accepted, refutation = self._prereply_audit(reply_txt, state.messages, fact_sheet, trigger)
                            if not accepted:
                                working_messages.append(assistant_message)
                                extra_facts = f"\n\n[VERIFIED FACT SHEET]:\n{fact_sheet[:3500]}" if fact_sheet else ""
                                working_messages.append(
                                    UserMessage(
                                        role="user",
                                        content=(
                                            f"[OMEGA PRE-REPLY AUDITOR REFUTED YOUR DRAFT ({trigger})]: "
                                            f"{refutation}{extra_facts}\n\n"
                                            "Fix this immediately: call any missing read/write tool(s) "
                                            "or correct the options/math/reply before responding to the customer."
                                        ),
                                    )
                                )
                                continue
                return assistant_message

            block_reasons: List[str] = []
            for tc in assistant_message.tool_calls:
                err, kind = self._validate_tool_contract(tc, observed_corpus)
                if err:
                    d = self._get_telem_fn()
                    if d is not None:
                        kmap = {
                            "kb_grounding": "kb_grounding_blocks",
                            "kb_gate": "kb_gate_blocks",
                            "id_grounding": "id_grounding_blocks",
                        }
                        d[kmap.get(kind, "schema_blocks")] += 1
                    block_reasons.append(f"[{kind.upper()}] {err}")
                    continue

                sig = f"{tc.name}:{vu.canonical_json(tc.arguments)}"
                is_mut = self._is_mutating_call(tc)
                if is_mut and (sig in self._turn_executed_writes or (self._kb_index is None and sig in self._executed_writes)):
                    d = self._get_telem_fn()
                    if d is not None:
                        d["dedupe_blocks"] += 1
                    block_reasons.append(f"[WRITE-IDEMPOTENCY] `{tc.name}` with these exact arguments was already executed.")
                    continue

                if tc.name == "log_verification" and self._verified_users:
                    d = self._get_telem_fn()
                    if d is not None:
                        d["dedupe_blocks"] += 1
                    block_reasons.append("[VERIFICATION-IDEMPOTENCY] `log_verification` was already called once.")
                    continue

                if self._should_prewrite_audit(tc) and turn_blocks < self._max_blocks_per_turn:
                    allowed, reason = self._prewrite_audit(tc, state.messages, fact_sheet)
                    if not allowed:
                        turn_blocks += 1
                        block_reasons.append(f"[PRE-WRITE AUDITOR BLOCK on `{tc.name}`] {reason}")

            if not block_reasons:
                for tc in assistant_message.tool_calls:
                    self._tool_call_id_to_name[tc.id] = tc.name
                    if tc.name in KB_TOOL_NAMES:
                        self._kb_tool_calls_count += 1
                    if tc.name in self._mutating_tools:
                        sig = f"{tc.name}:{vu.canonical_json(tc.arguments)}"
                        self._turn_executed_writes.add(sig)
                        if self._is_mutating_call(tc):
                            self._executed_writes.add(sig)
                            self._turn_mutating_calls.append(sig)
                            if tc.name != "unlock_discoverable_agent_tool":
                                sub_nm = (
                                    str(tc.arguments.get("agent_tool_name") or tc.name)
                                    if tc.name == "call_discoverable_agent_tool"
                                    else tc.name
                                )
                                self._episode_writes_log.append((sub_nm, vu.canonical_json(tc.arguments)))
                                sub_low = sub_nm.lower()
                                sub_args = (
                                    vu.safe_parse_args(tc.arguments.get("arguments"))
                                    if tc.name == "call_discoverable_agent_tool"
                                    else (tc.arguments or {})
                                )
                                if isinstance(sub_args, dict):
                                    for id_key in ("card_id", "account_id", "id"):
                                        eid = sub_args.get(id_key)
                                        if isinstance(eid, str) and eid:
                                            if "unfreeze" in sub_low or "close" in sub_low:
                                                self._frozen_entity_ids.discard(eid)
                                            elif "freeze" in sub_low:
                                                self._frozen_entity_ids.add(eid)
                    if tc.name == "give_discoverable_user_tool":
                        ut_nm = str(tc.arguments.get("discoverable_tool_name") or "").strip()
                        if ut_nm:
                            self._given_user_tools.add(ut_nm)
                    if tc.name == "log_verification":
                        uid = str(tc.arguments.get("user_id") or "").strip()
                        if uid:
                            self._verified_users.add(uid)
                return assistant_message

            working_messages.append(assistant_message)
            for tc in assistant_message.tool_calls:
                feedback = (
                    "OMEGA POLICY AUDITOR INTERCEPTED THIS TOOL CALL BEFORE EXECUTION:\n"
                    + "\n".join(block_reasons)
                    + "\nCarefully verify the cited evidence against policy/KB docs, observed outputs, and calculations. "
                    "Fix the tool call or perform the required lookup now."
                )
                working_messages.append(ToolMessage(id=tc.id, role="tool", content=feedback, error=True))

            # Never fail-open a blocked mutation on retry exhaustion
            if attempt >= max_internal_retries:
                working_messages.append(
                    UserMessage(
                        role="user",
                        content=(
                            "[OMEGA GOVERNANCE FINAL NOTICE]: Your proposed tool call remained blocked. "
                            "Do NOT call any tool now — reply directly in plain text to the customer explaining "
                            "the exact policy requirement, status, or next step."
                        ),
                    )
                )
                try:
                    final_msg = self._generate_fn(
                        model=self.llm,
                        tools=self.tools,
                        tool_choice="none",
                        messages=working_messages,
                        call_name="agent_response",
                        **self.llm_args,
                    )
                except Exception:
                    final_msg = self._generate_fn(
                        model=self.llm,
                        tools=self.tools,
                        messages=working_messages,
                        call_name="agent_response",
                        **self.llm_args,
                    )
                if final_msg.is_tool_call():
                    return AssistantMessage(
                        role="assistant",
                        content=(
                            final_msg.content
                            or "I can't execute that action right now because our policy prerequisites have not been satisfied yet. Please let me know how you'd like to proceed."
                        ),
                    )
                return final_msg

        return assistant_message
