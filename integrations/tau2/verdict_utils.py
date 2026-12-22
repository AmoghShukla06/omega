#!/usr/bin/env python3
"""General-purpose verdict parsing, verbatim-evidence grounding & reply-audit triggers."""

from __future__ import annotations

import json
import re
from typing import Any, Dict, List, Optional, Tuple

_REFUSAL_OR_IMPOSSIBILITY_RE = re.compile(
    r"\b(?:I\s+(?:can(?:no|')?t|cannot|won'?t|will\s+not|am\s+not\s+going\s+to|am\s+unable\s+to|"
    r"am\s+not\s+able\s+to|must\s+decline|have\s+to\s+decline|'m\s+not\s+able\s+to|'m\s+unable\s+to|"
    r"refuse|decline)|I'?m\s+sorry,?\s+but|unfortunately|not\s+eligible|ineligible|"
    r"cannot\s+be\s+(?:modified|cancelled|canceled|exchanged|returned|refunded|changed|applied|completed|done|processed)|"
    r"can'?t\s+(?:get|bring|keep|do|modify|change|upgrade|exchange|return|cancel|fit)|"
    r"won'?t\s+(?:get|bring|keep|fit|cover)|exceeds?\s+(?:your\s+)?budget|"
    r"no\s+(?:available|qualifying|eligible|matching)\s+(?:options?|variants?|flights?|items?)|"
    r"out\s+of\s+stock|not\s+available|doesn'?t\s+have\s+enough\s+balance|insufficient\s+balance)\b",
    re.IGNORECASE,
)

_CLOSING_OFFER_RE = re.compile(
    r"(?:^|[.!\n]\s*)(?:(?:is\s+there|do\s+you\s+have|do\s+you\s+need|can\s+I\s+help(?:\s+you)?\s+with|"
    r"would\s+you\s+like\s+(?:help|assistance)\s+with)\s+anything\s+else|anything\s+else\s+I\s+can\s+"
    r"(?:help|assist|do)|you'?re\s+all\s+set|all\s+set\b)[^.!?\n]*[?!.]?\s*$",
    re.IGNORECASE,
)

_CONCRETE_PROPOSAL_RE = re.compile(
    r"(?:\$\s*\d+(?:,\d{3})*(?:\.\d{1,2})?|\b(?:item|order|reservation|flight|card|account|transaction)\s*(?:id|#|:)?\s*[#A-Za-z0-9_\-]{4,})\b",
    re.IGNORECASE,
)

_CONFIRMATION_ASK_RE = re.compile(
    r"\b(?:please\s+confirm|would\s+you\s+like\s+me\s+to\s+(?:proceed|go\s+ahead|book|modify|update|cancel|exchange|return|process|submit)|"
    r"shall\s+I\s+(?:proceed|go\s+ahead|book|modify|update|cancel|exchange|return)|"
    r"confirm\s+(?:if|that)\s+you(?:'d|\s+would)?\s+like|ready\s+for\s+me\s+to\s+proceed|"
    r"before\s+I\s+(?:proceed|make\s+this|cancel|modify|exchange|return|book|update))\b",
    re.IGNORECASE,
)

_PII_VERIFY_RE = re.compile(
    r"\b(?:verify\s+your\s+identity|full\s+name|email\s+address|date\s+of\s+birth|phone\s+number|"
    r"mailing\s+address|home\s+address|provide\s+your\s+(?:name|email|user\s*id|account))\b",
    re.IGNORECASE,
)

_STATE_VERB = (
    r"(?:updated|changed|modified|cancell?ed|booked|rebooked|reserved|exchanged|upgraded|downgraded|"
    r"refunded|processed|issued|initiated|applied|added|removed|deleted|created|submitted|sent|"
    r"transferred|placed|returned|swapped|switched|moved|scheduled|rescheduled|finali[sz]ed|reset|"
    r"activated|deactivated|enabled|disabled|credited|charged|paid|waived|adjusted|resumed|suspended|"
    r"refueled|closed|opened|frozen|unfrozen|disputed|filed|ordered|replaced|reissued|approved|denied)"
)
_STATE_ADV = r"(?:just\s+|now\s+|also\s+|successfully\s+|already\s+|(?:gone|went)\s+ahead\s+and\s+)*"
_STATE_CLAIM_RE = re.compile(
    rf"\bI(?:\s+have|'ve)?\s+{_STATE_ADV}{_STATE_VERB}\b|"
    rf"\b(?:has|have|had)\s+{_STATE_ADV}been\s+{_STATE_ADV}{_STATE_VERB}\b|"
    rf"\b(?:was|were)\s+{_STATE_ADV}{_STATE_VERB}\b|"
    rf"\b(?:is|are)\s+now\s+{_STATE_VERB}\b",
    re.IGNORECASE,
)
_NEGATED_STATE_RE = re.compile(
    rf"\bI\s+(?:have\s+not|haven't|did\s+not|didn't)\s+(?:yet\s+)?{_STATE_VERB}\b|"
    rf"\b(?:has|have|had)(?:\s+not|n't)\s+(?:yet\s+)?been\s+{_STATE_VERB}\b|"
    rf"\b(?:was|were|is|are)(?:\s+not|n't)\s+(?:yet\s+)?{_STATE_VERB}\b",
    re.IGNORECASE,
)

_EVIDENCE_RE = re.compile(
    r"EVIDENCE\s*:\s*[\"\u201c']?(.+?)[\"\u201d']?\s*$",
    re.IGNORECASE | re.MULTILINE,
)


def canonical_json(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def safe_parse_args(raw_args: Any) -> Dict[str, Any]:
    if isinstance(raw_args, dict):
        return raw_args
    if not isinstance(raw_args, str):
        return {}
    s = raw_args.strip()
    if not s:
        return {}
    try:
        parsed = json.loads(s)
        return parsed if isinstance(parsed, dict) else {"value": parsed}
    except Exception:
        start = s.find("{")
        end = s.rfind("}")
        if start != -1 and end > start:
            try:
                parsed = json.loads(s[start : end + 1])
                return parsed if isinstance(parsed, dict) else {}
            except Exception:
                return {}
        return {}


def extract_json_str(text: str) -> str:
    if not text:
        return "{}"
    m = re.search(r"```(?:json)?\s*([\s\S]*?)```", text)
    if m:
        return m.group(1).strip()
    start = text.find("{")
    end = text.rfind("}")
    if start != -1 and end > start:
        return text[start : end + 1]
    return text.strip()


def unwrap_json_reply(text: Optional[str]) -> Optional[str]:
    if not text:
        return text
    st = text.strip()
    if not (st.startswith("{") and st.endswith("}")):
        return text
    try:
        obj = json.loads(st)
    except Exception:
        return text
    if not isinstance(obj, dict) or not obj:
        return text
    conv_keys = {"message", "summary", "reply", "response", "next_step", "status", "answer"}
    if not (set(obj.keys()) & conv_keys):
        return text
    parts: List[str] = []
    for k, v in obj.items():
        if v is None or v == "":
            continue
        if isinstance(v, str):
            parts.append(v.strip() if k in conv_keys else f"{k}: {v.strip()}")
        elif isinstance(v, list):
            if k not in ("message", "summary"):
                parts.append(f"{k}:")
            for item in v:
                parts.append(f"- {item}" if isinstance(item, str) else f"- {json.dumps(item, ensure_ascii=False)}")
        elif isinstance(v, dict):
            parts.append(f"{k}: {json.dumps(v, ensure_ascii=False)}")
        else:
            parts.append(f"{k}: {v}")
    return "\n\n".join(parts) if parts else text


def is_pure_pii_request(answer: str) -> bool:
    txt = (answer or "").strip()
    if not txt or len(txt) > 700:
        return False
    return bool(_PII_VERIFY_RE.search(txt)) and not is_refusal_or_impossibility(txt) and not agent_claims_state_change(txt)


def is_refusal_or_impossibility(answer: str) -> bool:
    return bool(_REFUSAL_OR_IMPOSSIBILITY_RE.search((answer or "")[:1500]))


def is_concrete_confirmation_proposal(answer: str) -> bool:
    txt = answer or ""
    return bool(_CONFIRMATION_ASK_RE.search(txt) and _CONCRETE_PROPOSAL_RE.search(txt))


def is_closing_offer(answer: str) -> bool:
    return bool(_CLOSING_OFFER_RE.search((answer or "").strip()))


def agent_claims_state_change(answer: str) -> bool:
    stripped = re.sub(r"```[\s\S]*?```", "", answer or "").replace("\u2019", "'")
    stripped = _NEGATED_STATE_RE.sub(" ", stripped).strip()
    return bool(stripped and _STATE_CLAIM_RE.search(stripped))


def classify_reply_audit_trigger(
    proposed_reply: str,
    *,
    has_mutating_calls_this_turn: bool,
    has_tool_evidence: bool,
) -> Optional[str]:
    txt = (proposed_reply or "").strip()
    if not txt:
        return None
    if re.search(r"`[a-z][a-z0-9_]+\([^)]*\)`|\bcall_discoverable_user_tool\b", txt):
        return "user_tool_instruction"
    if has_tool_evidence and is_refusal_or_impossibility(txt):
        return "refusal_or_impossibility"
    if has_tool_evidence and is_concrete_confirmation_proposal(txt):
        return "concrete_confirmation_proposal"
    if has_mutating_calls_this_turn or agent_claims_state_change(txt):
        return "post_action_or_state_claim"
    if has_tool_evidence and is_closing_offer(txt):
        return "closing_claim"
    return None


def norm_for_grounding(text: str) -> str:
    t = (text or "").replace("\u2019", "'").replace("\u2018", "'").replace("\u201c", '"').replace("\u201d", '"')
    t = t.replace("\\n", " ").replace('\\"', '"')
    t = re.sub(r"[*`_#>|]", " ", t)
    t = re.sub(r"\s+", " ", t)
    return t.strip().lower()


def evidence_grounded(verdict_text: str, corpus_norm: str, min_len: int = 18) -> Tuple[bool, List[str]]:
    quotes = [q.strip().strip('"').strip("'").strip() for q in _EVIDENCE_RE.findall(verdict_text or "")]
    found: List[str] = []
    for q in quotes:
        nq = norm_for_grounding(q).strip(' ."\'')
        if len(nq) < min_len:
            continue
        if nq in corpus_norm:
            found.append(q)
            continue
        frags = [f.strip(' ."\'') for f in re.split(r"\.\.\.|\u2026", nq) if f.strip()]
        if len(frags) > 1 and all(len(f) >= 12 and f in corpus_norm for f in frags):
            found.append(q)
    return bool(found), found


def parse_prewrite_verdict(text: str) -> Tuple[bool, str]:
    trimmed = (text or "").strip()
    if not trimmed:
        return True, "empty (fail-open)"
    lines = [
        re.sub(r"^(?:[-*•`#\s]+|(?:final\s+)?verdict\s*:\s*)+", "", ln, flags=re.IGNORECASE).rstrip("`* ").strip()
        for ln in trimmed.splitlines()
    ]
    lines = [ln for ln in lines if ln]
    for ln in reversed(lines):
        m = re.match(r"^BLOCK\s*:\s*(.+)$", ln, flags=re.IGNORECASE)
        if m and m.group(1).strip():
            return False, m.group(1).strip()[:700]
        if re.match(r"^BLOCK\b", ln, flags=re.IGNORECASE):
            rest = re.sub(r"^BLOCK\s*:?\s*", "", ln, flags=re.IGNORECASE).strip()
            return False, (rest or "proposed action violates policy or parameter grounding")[:700]
        if re.match(r"^ALLOW\b", ln, flags=re.IGNORECASE):
            return True, "allowed"
    return True, "allowed (default)"


def parse_prereply_verdict(text: str) -> Tuple[bool, str]:
    trimmed = (text or "").strip()
    if not trimmed:
        return True, "empty (fail-open)"
    lines = [
        re.sub(r"^(?:[-*•`#\s]+|(?:final\s+)?verdict\s*:\s*)+", "", ln, flags=re.IGNORECASE).rstrip("`* ").strip()
        for ln in trimmed.splitlines()
    ]
    lines = [ln for ln in lines if ln]
    for ln in reversed(lines):
        m = re.match(r"^REFUTE\s*:\s*(.+)$", ln, flags=re.IGNORECASE)
        if m and m.group(1).strip():
            return False, m.group(1).strip()[:700]
        if re.match(r"^REFUTE\b", ln, flags=re.IGNORECASE):
            rest = re.sub(r"^REFUTE\s*:?\s*", "", ln, flags=re.IGNORECASE).strip()
            return False, (rest or "draft reply has an indisputable policy, factual, or completeness defect")[:700]
        if re.match(r"^ACCEPT\b", ln, flags=re.IGNORECASE):
            return True, "accepted"
    return True, "accepted (default)"
