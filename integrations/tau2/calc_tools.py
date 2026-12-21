#!/usr/bin/env python3
"""
Pure, deterministic, read-only calendar-day, business-day & arithmetic helpers
for the Omega Policy-Verified Agent Runtime.

100% query-blind and domain-agnostic: zero KB, task, or DB knowledge; zero side effects.
"""

from __future__ import annotations

import ast
import calendar
import datetime as _dt
import math
import operator
import re
from typing import Optional, Tuple

_DATE_PATTERNS = (
    (re.compile(r"^\s*(\d{4})-(\d{1,2})-(\d{1,2})"), "ymd"),
    (re.compile(r"^\s*(\d{1,2})/(\d{1,2})/(\d{4})\s*$"), "mdy"),
    (re.compile(r"^\s*(\d{1,2})/(\d{1,2})/(\d{2})\s*$"), "mdy2"),
    (re.compile(r"^\s*(\d{1,2})/(\d{2})\s*$"), "my2"),
    (re.compile(r"^\s*(\d{1,2})/(\d{4})\s*$"), "my4"),
)


def parse_date(text: str) -> Tuple[Optional[_dt.date], str]:
    """Parse YYYY-MM-DD[ HH:MM:SS TZ], MM/DD/YYYY, MM/DD/YY, MM/YY, MM/YYYY, or 'Month D, YYYY'."""
    s = (text or "").strip()
    if not s:
        return None, "empty date"
    for rx, kind in _DATE_PATTERNS:
        m = rx.match(s)
        if not m:
            continue
        try:
            if kind == "ymd":
                return _dt.date(int(m.group(1)), int(m.group(2)), int(m.group(3))), ""
            if kind == "mdy":
                return _dt.date(int(m.group(3)), int(m.group(1)), int(m.group(2))), ""
            if kind == "mdy2":
                return _dt.date(2000 + int(m.group(3)), int(m.group(1)), int(m.group(2))), ""
            if kind in ("my2", "my4"):
                yr = int(m.group(2)) + (2000 if kind == "my2" else 0)
                mo = int(m.group(1))
                return _dt.date(yr, mo, calendar.monthrange(yr, mo)[1]), "interpreted as last day of month (MM/YY)"
        except ValueError as e:
            return None, f"invalid date '{s}': {e}"
    for fmt in ("%B %d, %Y", "%b %d, %Y", "%B %d %Y", "%b %d %Y", "%d %B %Y", "%Y/%m/%d"):
        try:
            return _dt.datetime.strptime(s, fmt).date(), ""
        except ValueError:
            continue
    return None, f"unrecognized date format '{s}' (use YYYY-MM-DD or MM/DD/YYYY)"


def weekdays_between(a: _dt.date, b: _dt.date) -> int:
    """Count Mon-Fri days in the half-open interval (a, b] (signed if b < a)."""
    if b == a:
        return 0
    sign = 1
    lo, hi = a, b
    if b < a:
        sign, lo, hi = -1, b, a
    days = (hi - lo).days
    full_weeks, rem = divmod(days, 7)
    count = full_weeks * 5
    start_wd = (lo.weekday() + 1) % 7
    for i in range(rem):
        if (start_wd + i) % 7 < 5:
            count += 1
    return sign * count


def _full_months_between(a: _dt.date, b: _dt.date) -> int:
    months = (b.year - a.year) * 12 + (b.month - a.month)
    if b.day < a.day:
        months -= 1
    return months


def date_difference_report(start_date: str, end_date: str) -> str:
    a, na = parse_date(start_date)
    b, nb = parse_date(end_date)
    if a is None or b is None:
        return f"Error: {na or nb}"
    sign = 1
    lo, hi = a, b
    if b < a:
        sign, lo, hi = -1, b, a
    days = (hi - lo).days
    months = _full_months_between(lo, hi)
    years = months // 12
    wk = abs(weekdays_between(lo, hi))
    notes = [n for n in (na, nb) if n]
    lines = [
        f"start_date = {a.isoformat()} ({a.strftime('%A')})",
        f"end_date   = {b.isoformat()} ({b.strftime('%A')})",
        f"calendar_days (end - start) = {sign * days}",
        f"complete_months_elapsed = {sign * months}",
        f"complete_years_elapsed = {sign * years}",
        f"weekdays_Mon_to_Fri_after_start_through_end = {sign * wk} (holidays NOT excluded)",
    ]
    for t in (2, 7, 9, 14, 30, 60, 90, 120, 180, 365):
        rel = "MORE than" if days > t else ("EXACTLY" if days == t else "LESS than")
        lines.append(f"  vs {t}-day window: {days} days is {rel} {t} days")
    if notes:
        lines.append("notes: " + "; ".join(notes))
    return "\n".join(lines)


def add_days_report(date: str, days: int, business_days: bool = False) -> str:
    a, na = parse_date(date)
    if a is None:
        return f"Error: {na}"
    try:
        n = int(days)
    except Exception:
        return f"Error: days must be an integer, got {days!r}"
    if not business_days:
        r = a + _dt.timedelta(days=n)
    else:
        step = 1 if n >= 0 else -1
        r = a
        left = abs(n)
        while left > 0:
            r = r + _dt.timedelta(days=step)
            if r.weekday() < 5:
                left -= 1
    kind = "business days (Mon-Fri; holidays NOT excluded)" if business_days else "calendar days"
    return (
        f"{a.isoformat()} ({a.strftime('%A')}) {'+' if n >= 0 else '-'} {abs(n)} {kind} = "
        f"{r.isoformat()} ({r.strftime('%A')}) | MM/DD/YYYY: {r.strftime('%m/%d/%Y')}"
        + (f" | note: {na}" if na else "")
    )


_BIN_OPS = {
    ast.Add: operator.add,
    ast.Sub: operator.sub,
    ast.Mult: operator.mul,
    ast.Div: operator.truediv,
    ast.FloorDiv: operator.floordiv,
    ast.Mod: operator.mod,
    ast.Pow: operator.pow,
}
_UN_OPS = {ast.UAdd: operator.pos, ast.USub: operator.neg}
_FUNCS = {
    "min": min,
    "max": max,
    "round": round,
    "abs": abs,
    "floor": math.floor,
    "ceil": math.ceil,
    "int": int,
    "sum": lambda *a: sum(a),
}


def _eval_node(node: ast.AST) -> float:
    if isinstance(node, ast.Expression):
        return _eval_node(node.body)
    if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)):
        return node.value
    if isinstance(node, ast.BinOp) and type(node.op) in _BIN_OPS:
        left, right = _eval_node(node.left), _eval_node(node.right)
        if isinstance(node.op, ast.Pow) and abs(right) > 64:
            raise ValueError("exponent too large")
        return _BIN_OPS[type(node.op)](left, right)
    if isinstance(node, ast.UnaryOp) and type(node.op) in _UN_OPS:
        return _UN_OPS[type(node.op)](_eval_node(node.operand))
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in _FUNCS and not node.keywords:
        return _FUNCS[node.func.id](*[_eval_node(a) for a in node.args])
    raise ValueError(f"unsupported expression element: {type(node).__name__}")


def _eval_single(raw_expr: str) -> str:
    label = ""
    expr_src = (raw_expr or "").strip()
    if ":" in expr_src:
        head, tail = expr_src.split(":", 1)
        if head.strip() and not re.search(r"[+\-*/()]", head):
            label = head.strip() + ": "
            expr_src = tail.strip()
    expr = expr_src.replace("$", "")
    expr = re.sub(r"(?<=\d),(?=\d{3}(?!\d))", "", expr)
    expr = re.sub(r"(\d+(?:\.\d+)?)\s*%", r"(\1/100)", expr)
    if not expr or len(expr) > 400:
        return f"{label}Error: empty or too-long expression"
    try:
        tree = ast.parse(expr, mode="eval")
        val = _eval_node(tree)
    except ZeroDivisionError:
        return f"{label}Error: division by zero"
    except Exception as e:
        return f"{label}Error: {e}"
    if isinstance(val, float):
        fl = math.floor(val + 1e-9)
        return f"{label}{expr_src} = {val:.6f} (cents: {round(val + 1e-12, 2):.2f}, floor: {fl})"
    return f"{label}{expr_src} = {val}"


def calculate_report(expression: str) -> str:
    raw = (expression or "").strip()
    if not raw:
        return "Error: empty expression"
    parts = [p.strip() for p in re.split(r"[\n;]+", raw) if p.strip()]
    if len(parts) == 1:
        return _eval_single(parts[0])
    if len(parts) > 60:
        return "Error: at most 60 batch expressions per call"
    return "\n".join(_eval_single(p) for p in parts)
