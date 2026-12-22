#!/usr/bin/env python3
"""
100% Domain-Agnostic Deterministic Fact & ID-Grounding Engine.

Works uniformly across any JSON-returning or numbered-record tool environment.
Zero task IDs, zero hardcoded KB doc IDs, zero domain constants.
"""

from __future__ import annotations

import datetime
import json
import re
from typing import Any, Dict, List, Optional, Set, Tuple

_DATE_PATTERNS = (
    ("%Y-%m-%d", re.compile(r"\b(\d{4}-\d{2}-\d{2})\b")),
    ("%m/%d/%Y", re.compile(r"\b(\d{2}/\d{2}/\d{4})\b")),
)

_ID_KEY_RE = re.compile(r"(?:^|_)(?:id|ids|number|code)$", re.IGNORECASE)

_NON_GROUNDED_ID_KEYS = {
    "zip", "zip_code", "postal_code", "phone_number", "country_code",
    "promo_code", "reason_code", "bypass_code", "recovery_code",
    "verification_code", "card_number", "routing_number", "account_number",
    "cvv", "pin", "confirmation_code",
}


def parse_date_any(text: str) -> Optional[datetime.date]:
    if not text:
        return None
    s = str(text).strip()
    for fmt, rx in _DATE_PATTERNS:
        m = rx.search(s)
        if m:
            try:
                return datetime.datetime.strptime(m.group(1), fmt).date()
            except ValueError:
                pass
    return None


def weekdays_between(d1: datetime.date, d2: datetime.date) -> int:
    if d1 == d2:
        return 0
    sign = 1 if d2 > d1 else -1
    lo, hi = (d1, d2) if d2 > d1 else (d2, d1)
    total_days = (hi - lo).days
    full_weeks, rem = divmod(total_days, 7)
    biz = full_weeks * 5
    for i in range(1, rem + 1):
        if (lo + datetime.timedelta(days=i)).weekday() < 5:
            biz += 1
    return sign * biz


def extract_current_date(policy_text: str, observed_time_str: Optional[str] = None) -> Optional[datetime.date]:
    if observed_time_str:
        dt = parse_date_any(observed_time_str)
        if dt is not None:
            return dt
    m = re.search(
        r"current\s+(?:time|date)\s+is\s+([0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{2}/[0-9]{2}/[0-9]{4})",
        policy_text or "",
        re.IGNORECASE,
    )
    return parse_date_any(m.group(1)) if m else None


def _try_parse_json(text: str) -> Optional[Any]:
    if not text:
        return None
    s = text.strip()
    if s.startswith("{") or s.startswith("["):
        try:
            return json.loads(s)
        except Exception:
            pass
    if "Record ID:" in s or re.search(r"(?m)^\s*1\.\s+\S", s):
        blocks = re.split(r"(?m)^\s*\d+\.\s+", s)
        records: List[Dict[str, Any]] = []
        for blk in blocks[1:]:
            rec: Dict[str, Any] = {}
            for raw_ln in blk.splitlines():
                ln = raw_ln.strip()
                if ":" not in ln:
                    continue
                k, v = ln.split(":", 1)
                k = k.strip().lower().replace(" ", "_")
                v = v.strip()
                if not k or not v:
                    continue
                m_money = re.match(r"^\$?(-?\d+(?:,\d{3})*(?:\.\d+)?)$", v)
                if m_money:
                    try:
                        rec[k] = float(m_money.group(1).replace(",", ""))
                        continue
                    except ValueError:
                        pass
                rec[k] = v
            if len(rec) >= 2:
                records.append(rec)
        if len(records) >= 2:
            return records
    return None


def _fmt_options_compact(opts: Any) -> str:
    if isinstance(opts, dict):
        return ", ".join(f"{k}={v}" for k, v in sorted(opts.items()))
    return str(opts)[:120]


def _summarize_variant_catalog(obj: Dict[str, Any], out: List[str]) -> bool:
    variants = obj.get("variants")
    if not isinstance(variants, dict) or not variants:
        return False
    name = obj.get("name") or obj.get("title") or obj.get("product_id") or "catalog_item"
    pid = obj.get("product_id") or obj.get("id") or ""
    avail: List[Tuple[float, str, str]] = []
    unavail_cnt = 0
    for vid, vdata in variants.items():
        if not isinstance(vdata, dict):
            continue
        price = vdata.get("price")
        if not isinstance(price, (int, float)):
            continue
        is_avail = vdata.get("available", True)
        opts_str = _fmt_options_compact(vdata.get("options") or {})
        if is_avail:
            avail.append((float(price), str(vdata.get("item_id") or vid), opts_str))
        else:
            unavail_cnt += 1
    if not avail and unavail_cnt == 0:
        return False
    avail.sort(key=lambda x: (x[0], x[1]))
    header = f"[CATALOG: {name} (id={pid})] total={len(avail)+unavail_cnt}, available={len(avail)}, unavailable={unavail_cnt}"
    if not avail:
        out.append(header + " | NO AVAILABLE VARIANTS")
        return True
    cheapest_price = avail[0][0]
    cheapest_all = [x for x in avail if abs(x[0] - cheapest_price) < 1e-6][:5]
    top_cheap = "; ".join(f"{iid} @ ${p:.2f} ({opts})" for p, iid, opts in cheapest_all)
    max_p, max_id, max_opts = avail[-1]
    line = f"{header}\n  Cheapest available (${cheapest_price:.2f}): {top_cheap}"
    if len(avail) > len(cheapest_all):
        next_tiers = [x for x in avail if x[0] > cheapest_price + 1e-6][:4]
        if next_tiers:
            nt_str = "; ".join(f"{iid} @ ${p:.2f} ({opts})" for p, iid, opts in next_tiers)
            line += f"\n  Next cheapest available: {nt_str}"
        line += f"\n  Most expensive available: {max_id} @ ${max_p:.2f} ({max_opts})"
    out.append(line)
    return True


def _summarize_flight_list(items: List[Any], tool_name: str, out: List[str]) -> bool:
    if not items or not all(isinstance(x, (dict, list)) for x in items[:5]):
        return False
    if isinstance(items[0], dict) and "flight_number" in items[0] and ("prices" in items[0] or "status" in items[0]):
        avail_by_cabin: Dict[str, List[Tuple[float, str]]] = {}
        total_avail = 0
        for fl in items:
            if not isinstance(fl, dict) or str(fl.get("status") or "available").lower() != "available":
                continue
            total_avail += 1
            fnum = fl.get("flight_number", "?")
            dep = fl.get("scheduled_departure_time_est") or fl.get("departure_time") or ""
            arr = fl.get("scheduled_arrival_time_est") or fl.get("arrival_time") or ""
            orig = fl.get("origin", "")
            dest = fl.get("destination", "")
            prices = fl.get("prices") or {}
            seats = fl.get("available_seats") or {}
            if isinstance(prices, dict):
                for cab, pr in prices.items():
                    if isinstance(pr, (int, float)):
                        sc = seats.get(cab, "?") if isinstance(seats, dict) else "?"
                        if isinstance(sc, int) and sc <= 0:
                            continue
                        avail_by_cabin.setdefault(cab, []).append(
                            (float(pr), f"{fnum} {orig}->{dest} {dep}-{arr} (${pr:.2f}, seats={sc})")
                        )
        if avail_by_cabin:
            lines = [f"[OPTIONS ({tool_name})]: {total_avail}/{len(items)} available"]
            for cab in sorted(avail_by_cabin.keys()):
                ranked = sorted(avail_by_cabin[cab], key=lambda x: x[0])
                lines.append(f"  {cab} cheapest: " + "; ".join(desc for _, desc in ranked[:4]))
            out.append("\n".join(lines))
            return True
    if isinstance(items[0], list) and len(items[0]) == 2 and isinstance(items[0][0], dict) and "flight_number" in items[0][0]:
        avail_by_cabin = {}
        for pair in items:
            if not (isinstance(pair, list) and len(pair) == 2 and all(isinstance(l, dict) for l in pair)):
                continue
            l1, l2 = pair
            if str(l1.get("status", "available")).lower() != "available" or str(l2.get("status", "available")).lower() != "available":
                continue
            p1, p2 = l1.get("prices") or {}, l2.get("prices") or {}
            s1, s2 = l1.get("available_seats") or {}, l2.get("available_seats") or {}
            for cab in set(p1.keys()) & set(p2.keys()):
                if isinstance(p1[cab], (int, float)) and isinstance(p2[cab], (int, float)):
                    min_seats = min(int(s1.get(cab, 99)), int(s2.get(cab, 99)))
                    if min_seats <= 0:
                        continue
                    tot = float(p1[cab]) + float(p2[cab])
                    desc = (
                        f"{l1.get('flight_number')}+{l2.get('flight_number')} "
                        f"{l1.get('origin')}->{l1.get('destination')}->{l2.get('destination')} "
                        f"(${tot:.2f} = ${p1[cab]}+${p2[cab]}, min_seats={min_seats})"
                    )
                    avail_by_cabin.setdefault(cab, []).append((tot, desc))
        if avail_by_cabin:
            lines = [f"[MULTI-LEG OPTIONS ({tool_name})]: {len(items)} itineraries"]
            for cab in sorted(avail_by_cabin.keys()):
                ranked = sorted(avail_by_cabin[cab], key=lambda x: x[0])
                lines.append(f"  {cab} cheapest: " + "; ".join(desc for _, desc in ranked[:4]))
            out.append("\n".join(lines))
            return True
    return False


def _summarize_record_totals(obj: Dict[str, Any], out: List[str]) -> bool:
    added = False
    if "order_id" in obj and isinstance(obj.get("items"), list):
        items = obj["items"]
        total = sum(float(it.get("price") or 0.0) for it in items if isinstance(it, dict))
        item_desc = "; ".join(
            f"{it.get('name', '?')} [prod={it.get('product_id')}, item={it.get('item_id')}, ${float(it.get('price') or 0):.2f}, {_fmt_options_compact(it.get('options') or {})}]"
            for it in items if isinstance(it, dict)
        )
        pmts = obj.get("payment_history") or []
        pmt_desc = ", ".join(
            f"{p.get('transaction_type')} ${p.get('amount')} via {p.get('payment_method_id')}"
            for p in pmts if isinstance(p, dict)
        )
        out.append(
            f"[ORDER {obj['order_id']}] status={obj.get('status')} | items_count={len(items)} | exact_items_sum=${total:.2f} | payments=[{pmt_desc}]\n"
            f"  Items: {item_desc}"
        )
        added = True
    if "reservation_id" in obj and isinstance(obj.get("flights"), list):
        fls = obj["flights"]
        pax = obj.get("passengers") or []
        fl_sum = sum(float(f.get("price") or 0.0) for f in fls if isinstance(f, dict))
        pmts = obj.get("payment_history") or []
        pmt_sum = sum(float(p.get("amount") or 0.0) for p in pmts if isinstance(p, dict))
        out.append(
            f"[RESERVATION {obj['reservation_id']}] cabin={obj.get('cabin')} | trip_type={obj.get('trip_type')} | "
            f"pax={len(pax)} | total_bags={obj.get('total_baggages')} (nonfree={obj.get('nonfree_baggages')}) | "
            f"insurance={obj.get('insurance')} | created_at={obj.get('created_at')} | "
            f"flight_unit_sum=${fl_sum:.2f} | payment_history_net=${pmt_sum:.2f}"
        )
        added = True
    if "user_id" in obj and isinstance(obj.get("payment_methods"), dict):
        pms = obj["payment_methods"]
        pm_parts = []
        for pmid, pdata in sorted(pms.items()):
            if not isinstance(pdata, dict):
                continue
            src = pdata.get("source") or pdata.get("type") or "pm"
            if "amount" in pdata:
                pm_parts.append(f"{pmid} ({src}, amount=${pdata['amount']})")
            elif "balance" in pdata:
                pm_parts.append(f"{pmid} ({src}, balance=${pdata['balance']})")
            else:
                pm_parts.append(f"{pmid} ({src})")
        mem = f" | membership={obj['membership']}" if "membership" in obj else ""
        out.append(f"[USER {obj['user_id']}]{mem} | payment_methods: " + "; ".join(pm_parts))
        added = True
    return added


def _summarize_record_list(items: List[Any], tool_name: str, out: List[str]) -> bool:
    if not items or not isinstance(items[0], dict):
        return False
    keys = set(items[0].keys())
    amt_key = next((k for k in ("amount", "transaction_amount", "total", "balance", "amount_due", "price") if k in keys), None)
    if amt_key is None and len(items) < 2:
        return False
    lines: List[str] = []
    if amt_key is not None:
        vals = [float(x[amt_key]) for x in items if isinstance(x, dict) and isinstance(x.get(amt_key), (int, float))]
        if vals:
            lines.append(
                f"[RECORD LIST ({tool_name})]: count={len(items)} | exact_sum({amt_key})={sum(vals):.2f} | "
                f"min={min(vals):.2f} | max={max(vals):.2f}"
            )
    else:
        lines.append(f"[RECORD LIST ({tool_name})]: count={len(items)}")
    if len(items) <= 40:
        rew_key = next((k for k in ("rewards_earned", "points_earned", "cashback", "cash_back", "points", "fee") if k in keys), None)
        id_key = next((k for k in ("transaction_id", "id", "record_id", "account_id", "card_id", "referral_id", "bill_id", "order_id") if k in keys), None)
        date_key = next((k for k in ("date", "transaction_date", "created_at", "posted_date") if k in keys), None)
        grp_key = next((k for k in ("credit_card_type", "account_type", "card_type", "referred_account_type") if k in keys), None)
        cat_key = next((k for k in ("category", "merchant", "merchant_name", "status") if k in keys), None)
        for idx_i, row in enumerate(items, 1):
            if not isinstance(row, dict):
                continue
            parts: List[str] = []
            if id_key and row.get(id_key) is not None:
                parts.append(str(row[id_key]))
            if date_key and row.get(date_key) is not None:
                parts.append(f"date={row[date_key]}")
            if grp_key and row.get(grp_key) is not None:
                parts.append(str(row[grp_key]))
            if cat_key and row.get(cat_key) is not None:
                parts.append(f"{cat_key}={row[cat_key]}")
            if "merchant_name" in row and cat_key != "merchant_name":
                parts.append(f"merchant={row['merchant_name']}")
            elif "merchant" in row and cat_key != "merchant":
                parts.append(f"merchant={row['merchant']}")
            if "status" in row and cat_key != "status":
                parts.append(f"status={row['status']}")
            amt_v = row.get(amt_key) if amt_key else None
            if isinstance(amt_v, (int, float)):
                parts.append(f"amt=${amt_v:.2f}")
            if rew_key and row.get(rew_key) is not None:
                rv = row[rew_key]
                parts.append(f"{rew_key}={rv}")
                m_num = re.search(r"([0-9]+(?:\.[0-9]+)?)", str(rv))
                if m_num and isinstance(amt_v, (int, float)) and amt_v > 0:
                    parts.append(f"rate={float(m_num.group(1))/float(amt_v):.4f}/$")
            if parts:
                lines.append(f"  {idx_i}. " + " | ".join(parts))
    if lines:
        out.append("\n".join(lines))
        return True
    return False


def build_deterministic_fact_sheet(
    tool_outputs: List[Tuple[str, str]],
    policy_text: str = "",
    observed_current_time: Optional[str] = None,
    max_chars: int = 12000,
) -> str:
    sections: List[str] = []
    seen_blocks: Set[str] = set()
    for tname, raw in tool_outputs:
        parsed = _try_parse_json(raw)
        if parsed is None:
            continue
        local_out: List[str] = []
        if isinstance(parsed, dict):
            _summarize_variant_catalog(parsed, local_out)
            _summarize_record_totals(parsed, local_out)
            for k, v in parsed.items():
                if isinstance(v, list) and v and isinstance(v[0], dict):
                    _summarize_record_list(v, f"{tname}.{k}", local_out)
        elif isinstance(parsed, list):
            if not _summarize_flight_list(parsed, tname, local_out):
                _summarize_record_list(parsed, tname, local_out)
        for blk in local_out:
            if blk not in seen_blocks:
                seen_blocks.add(blk)
                sections.append(blk)

    cur_date = extract_current_date(policy_text, observed_current_time)
    if cur_date is not None:
        all_text = "\n".join(raw[-3000:] for _, raw in tool_outputs[-12:])
        raw_dates: List[str] = []
        for _, rx in _DATE_PATTERNS:
            raw_dates.extend(rx.findall(all_text))
        seen_d: Set[str] = set()
        d_lines: List[str] = []
        for rd in raw_dates:
            if rd in seen_d:
                continue
            seen_d.add(rd)
            dt_obj = parse_date_any(rd)
            if dt_obj is not None and dt_obj != cur_date:
                cal = (cur_date - dt_obj).days
                biz = weekdays_between(dt_obj, cur_date)
                d_lines.append(
                    f"  - {rd} ({dt_obj.isoformat()}, {dt_obj.strftime('%a')}): "
                    f"(today - date) = {cal} calendar days, {biz} Mon-Fri weekdays"
                )
            if len(d_lines) >= 18:
                break
        if d_lines:
            sections.append(
                f"[DETERMINISTIC DATE DELTAS (today={cur_date.isoformat()} {cur_date.strftime('%a')})]\n"
                + "\n".join(d_lines)
            )
    if not sections:
        return ""
    joined = "\n\n".join(sections)
    return joined[:max_chars] + "\n...[fact sheet truncated]..." if len(joined) > max_chars else joined


def check_id_grounding(
    tool_name: str,
    arguments: Dict[str, Any],
    observed_text_corpus: str,
) -> Optional[str]:
    if not arguments or not observed_text_corpus:
        return None
    tl = (tool_name or "").lower()
    if any(tl.startswith(p) for p in ("get_", "find_", "search_", "list_", "check_", "lookup_", "kb_")):
        return None

    def _walk(obj: Any, key_hint: str = "") -> Optional[str]:
        if isinstance(obj, dict):
            for k, v in obj.items():
                err = _walk(v, str(k))
                if err:
                    return err
        elif isinstance(obj, list):
            for el in obj:
                err = _walk(el, key_hint)
                if err:
                    return err
        elif isinstance(obj, str):
            val = obj.strip()
            kl = key_hint.lower()
            if (
                val
                and len(val) >= 4
                and kl not in _NON_GROUNDED_ID_KEYS
                and _ID_KEY_RE.search(kl)
                and not val.startswith("http")
            ):
                if val not in observed_text_corpus and val.lstrip("#") not in observed_text_corpus:
                    return (
                        f"ID-grounding violation in `{tool_name}`: `{key_hint}={val!r}` has NOT appeared "
                        f"verbatim in any observed tool output or user message. Verify the exact ID from live records."
                    )
        return None

    return _walk(arguments)
