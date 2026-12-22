#!/usr/bin/env python3
"""Value-free reproducible table generator for Omega research papers P1-P4 (+ P5 Harness).

Reads an explicit manifest of aggregate/sealed RESULT and READ records, enforces:
1. Every cited record exists on disk and matches its declared SHA-256 prefix.
2. JSON inputs contain zero forbidden benchmark-item keys (question/gold/answer/prompt/transcript/rubric/messages).
3. Manifest cells contain zero SOTA/superiority claim wording.
4. Deterministic byte-identical outputs:
   - MEASURED-ROWS-GENERATED.md
   - paper-tables-generated.tex
   - MEASURED-ROWS-LEDGER.json

DEV / INTERNAL. Zero network or model calls.
"""
import argparse
import hashlib
import json
import re
import sys
from pathlib import Path

FORBIDDEN_JSON_KEYS = frozenset({
    "question",
    "questions",
    "gold",
    "gold_answer",
    "gold_answers",
    "ground_truth",
    "answer",
    "answers",
    "prompt",
    "prompts",
    "transcript",
    "transcripts",
    "rubric",
    "rubrics",
    "messages",
    "conversation",
    "conversations",
    "reference_answer",
    "expected_answer",
    "task_text",
})

FORBIDDEN_CLAIM_RE = re.compile(
    r"\b(?:state[- ]of[- ]the[- ]art|sota\s+winner|world[- ]best|beats\s+all|proves\s+superiority)\b",
    re.IGNORECASE,
)

REQUIRED_ROW_FIELDS = (
    "paper",
    "claim_id",
    "benchmark",
    "setting",
    "omega_value",
    "delta_ci_p",
    "control_or_baseline",
    "status",
    "record_path",
    "record_sha256_prefix",
    "notes",
)

ALLOWED_STATUSES = frozenset({
    "MEASURED_DEV",
    "PARTIAL",
    "INVALID_INSTRUMENT",
    "NOT_RUN",
    "IN_FLIGHT",
    "MISSING",
})


def fail(code: str, detail: str = "") -> None:
    msg = f"{code}: {detail}" if detail else code
    sys.stderr.write(msg + "\n")
    sys.exit(2)


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def scan_json_value_free(obj, path_str: str, trail: str = "") -> None:
    if isinstance(obj, dict):
        for k, v in obj.items():
            kl = str(k).strip().lower()
            if kl in FORBIDDEN_JSON_KEYS:
                fail("VALUE_FREE_VIOLATION", f"{path_str} contains forbidden key '{k}' at {trail or '<root>'}")
            scan_json_value_free(v, path_str, f"{trail}.{k}" if trail else str(k))
    elif isinstance(obj, list):
        for idx, item in enumerate(obj):
            scan_json_value_free(item, path_str, f"{trail}[{idx}]")


def escape_md(text: str) -> str:
    return str(text).replace("|", "\\|").replace("\n", " ").strip()


_TEX_MAP = {
    "\\": r"\textbackslash{}",
    "&": r"\&",
    "%": r"\%",
    "$": r"\$",
    "#": r"\#",
    "_": r"\_",
    "{": r"\{",
    "}": r"\}",
    "~": r"\textasciitilde{}",
    "^": r"\textasciicircum{}",
    "<": r"\textless{}",
    ">": r"\textgreater{}",
}
_TEX_RE = re.compile("|".join(re.escape(k) for k in _TEX_MAP))


def escape_tex(text: str) -> str:
    s = str(text).replace("\n", " ").strip()
    return _TEX_RE.sub(lambda m: _TEX_MAP[m.group(0)], s)


def validate_and_resolve(manifest: dict) -> list[dict]:
    if manifest.get("schema") != "omega.paper-tables-manifest.v1":
        fail("MANIFEST_SCHEMA_INVALID", str(manifest.get("schema")))
    rows = manifest.get("rows")
    if not isinstance(rows, list) or not rows:
        fail("MANIFEST_ROWS_EMPTY")

    verified = []
    seen_ids = set()
    for idx, row in enumerate(rows):
        if not isinstance(row, dict):
            fail("MANIFEST_ROW_SHAPE", f"row {idx}")
        for field in REQUIRED_ROW_FIELDS:
            if field not in row or not isinstance(row[field], str) or not row[field].strip():
                fail("MANIFEST_FIELD_MISSING", f"row {idx} missing {field}")
        cid = row["claim_id"].strip()
        if cid in seen_ids:
            fail("MANIFEST_DUPLICATE_CLAIM_ID", cid)
        seen_ids.add(cid)

        status = row["status"].strip()
        if status not in ALLOWED_STATUSES:
            fail("MANIFEST_STATUS_INVALID", f"{cid}: {status}")

        for cell_key in ("omega_value", "delta_ci_p", "notes", "benchmark", "setting"):
            if FORBIDDEN_CLAIM_RE.search(row[cell_key]):
                fail("FORBIDDEN_CLAIM_WORDING", f"{cid}.{cell_key}")

        rec_path = Path(row["record_path"])
        if not rec_path.is_file() or rec_path.is_symlink():
            fail("RECORD_MISSING_OR_SYMLINK", f"{cid}: {rec_path}")

        actual_sha = sha256_file(rec_path)
        expected_prefix = row["record_sha256_prefix"].strip().lower()
        if len(expected_prefix) < 8 or not actual_sha.startswith(expected_prefix):
            fail(
                "RECORD_SHA256_MISMATCH",
                f"{cid}: expected prefix {expected_prefix}, actual {actual_sha[:12]} ({rec_path})",
            )

        if rec_path.suffix.lower() == ".json":
            try:
                parsed = json.loads(rec_path.read_text(encoding="utf-8"))
            except Exception as exc:
                fail("RECORD_JSON_INVALID", f"{cid}: {exc}")
            scan_json_value_free(parsed, str(rec_path))

        verified.append({
            **{k: row[k].strip() for k in REQUIRED_ROW_FIELDS},
            "record_sha256_full": actual_sha,
            "record_bytes": rec_path.stat().st_size,
        })

    return verified


def render_markdown(manifest: dict, rows: list[dict], manifest_sha: str) -> str:
    label = manifest.get("label", "DEV / INTERNAL. No SOTA claim.")
    lines = [
        f"# Generated Measured-Rows Tables ({manifest.get('generated_for', 'omega-bench')})",
        "",
        f"> **Label:** {label}",
        f"> **Manifest SHA-256:** `{manifest_sha[:12]}` | **Verified Rows:** `{len(rows)}`",
        "",
        "| Paper | Claim ID | Benchmark | Setting | Omega Result | Delta / CI / p | Control / Published Baseline | Status | Record SHA-8 |",
        "|---|---|---|---|---|---|---|---|---|",
    ]
    for r in rows:
        lines.append(
            "| "
            + " | ".join([
                escape_md(r["paper"]),
                f"`{escape_md(r['claim_id'])}`",
                escape_md(r["benchmark"]),
                escape_md(r["setting"]),
                escape_md(r["omega_value"]),
                escape_md(r["delta_ci_p"]),
                escape_md(r["control_or_baseline"]),
                f"`{escape_md(r['status'])}`",
                f"`{r['record_sha256_full'][:8]}`",
            ])
            + " |"
        )
    lines.append("")
    lines.append("## Provenance & Limitations Notes")
    lines.append("")
    for r in rows:
        lines.append(
            f"- **`{r['claim_id']}`** ({r['paper']}, `{r['status']}`, `{r['record_sha256_full'][:8]}`): {r['notes']} (`{r['record_path']}`)"
        )
    lines.append("")
    return "\n".join(lines)


def render_latex(manifest: dict, rows: list[dict], manifest_sha: str) -> str:
    label = escape_tex(manifest.get("label", "DEV / INTERNAL. No SOTA claim."))
    papers = []
    for r in rows:
        if r["paper"] not in papers:
            papers.append(r["paper"])

    out = [
        "% Auto-generated by bench/paper-tables/generate_paper_tables.py — DO NOT HAND-EDIT.",
        f"% Label: {label}",
        f"% Manifest SHA-256: {manifest_sha}",
        "",
    ]
    for paper in papers:
        subset = [r for r in rows if r["paper"] == paper]
        out.extend([
            f"% === {escape_tex(paper)} ===",
            r"\begin{table*}[htbp]",
            r"\centering",
            r"\scriptsize",
            f"\\caption{{{escape_tex(paper)} verified measured rows ({label}).}}",
            f"\\label{{tab:ref332-{re.sub(r'[^a-z0-9]+', '-', paper.lower()).strip('-')}}}",
            r"\begin{tabularx}{\textwidth}{P{0.16\textwidth}P{0.20\textwidth}P{0.21\textwidth}YP{0.11\textwidth}l}",
            r"\toprule",
            r"Claim ID & Benchmark & Measured Result & Delta / CI / $p$ & Status & SHA-8 \\",
            r"\midrule",
        ])
        for r in subset:
            out.append(
                f"\\texttt{{{escape_tex(r['claim_id'])}}} & "
                f"{escape_tex(r['benchmark'])} & "
                f"{escape_tex(r['omega_value'])} & "
                f"{escape_tex(r['delta_ci_p'])} & "
                f"\\texttt{{{escape_tex(r['status'])}}} & "
                f"\\texttt{{{r['record_sha256_full'][:8]}}} \\\\"
            )
        out.extend([
            r"\bottomrule",
            r"\end{tabularx}",
            r"\end{table*}",
            "",
        ])
    return "\n".join(out)


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate deterministic value-free P1-P4 paper tables")
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    mpath = Path(args.manifest)
    if not mpath.is_file() or mpath.is_symlink():
        fail("MANIFEST_MISSING", str(mpath))

    manifest_sha = sha256_file(mpath)
    manifest = json.loads(mpath.read_text(encoding="utf-8"))
    rows = validate_and_resolve(manifest)

    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)

    md_text = render_markdown(manifest, rows, manifest_sha)
    tex_text = render_latex(manifest, rows, manifest_sha)

    md_path = out_dir / "MEASURED-ROWS-GENERATED.md"
    tex_path = out_dir / "paper-tables-generated.tex"
    ledger_path = out_dir / "MEASURED-ROWS-LEDGER.json"

    md_path.write_text(md_text, encoding="utf-8")
    tex_path.write_text(tex_text, encoding="utf-8")

    ledger = {
        "schema": "omega.paper-tables-ledger.v1",
        "generated_for": manifest.get("generated_for", "omega-bench"),
        "label": manifest.get("label", "DEV / INTERNAL"),
        "manifest_sha256": manifest_sha,
        "verified_rows": len(rows),
        "outputs": {
            "markdown_sha256": sha256_file(md_path),
            "latex_sha256": sha256_file(tex_path),
        },
        "rows": rows,
    }
    ledger_path.write_text(json.dumps(ledger, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(json.dumps({
        "status": "GENERATED_OK",
        "verified_rows": len(rows),
        "markdown_sha8": ledger["outputs"]["markdown_sha256"][:8],
        "latex_sha8": ledger["outputs"]["latex_sha256"][:8],
    }))


if __name__ == "__main__":
    main()
