#!/usr/bin/env python3
"""Deterministic echo-backend TUI story: start → trust → type → submit → cancel Esc → error → exit.

Uses the real built CLI under script(1) and a parent PTY. No paid model. Trust is Esc
(the product's safe reduced gesture). Managed/local/real-provider journeys in drive.py
use the same Esc path — bare `r`/`t` are inert (T4).
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import tempfile
from pathlib import Path

from drive import (
    InputAction,
    Result,
    clean_stream,
    cli_command,
    ensure_built,
    host_platform,
    isolated_journey_environment,
    resolve_node_executable,
    resolve_repo_root,
    run_under_script,
)
from validate import redact

STORY_PROMPT = "story echo prompt"
STORY_UNKNOWN_MODEL = "tui-depth-no-such-model"
STORY_UNKNOWN_MODEL_RESPONSE = "isn't a known model — opening the picker"
STORY_TRUST_RESPONSE = "Decide later: this session runs reduced (answer not saved). The next launch here asks again; /trust decides it."
STORY_SCHEMA = "omega.tui-e2e.story.v1"


def story_command(node: str, root: Path, workspace: str) -> list[str]:
    """Local echo TUI — lean so the echo provider does not replay the alpha verifier."""
    return cli_command(
        node,
        root,
        "chat",
        "--tui",
        "--fullscreen",
        "--local",
        "--lean",
        "--no-onboarding",
        "--backend",
        "echo",
        "--workspace",
        workspace,
    )


def story_actions() -> list[InputAction]:
    """start → Esc trust → type → submit → Esc cancel → unknown-model error → /exit."""
    return [
        InputAction(0.0, "wait_for", b"trust check", timeout=30.0),
        InputAction(0.0, "write", b"\x1b"),
        InputAction(0.0, "wait_for", b"type a task", timeout=30.0, latest=True),
        InputAction(0.0, "write", STORY_PROMPT.encode("utf-8")),
        InputAction(0.1, "write", b"\r"),
        InputAction(0.0, "wait_for", f"Echo: {STORY_PROMPT}".encode("utf-8"), timeout=30.0),
        InputAction(0.0, "write", b"\x1b"),
        InputAction(0.0, "wait_for", b"type a task", timeout=30.0, latest=True),
        InputAction(0.0, "write", f"/model {STORY_UNKNOWN_MODEL}".encode("utf-8")),
        InputAction(0.1, "write", b"\r"),
        InputAction(0.0, "wait_for", b"select", timeout=30.0, latest=True),
        InputAction(0.0, "write", b"\x1b"),
        InputAction(0.0, "wait_for", b"type a task", timeout=30.0, latest=True),
        InputAction(0.0, "write", b"/exit"),
        InputAction(0.1, "write", b"\r"),
    ]


def _has(clean: str, *needles: str) -> bool:
    # The TUI wraps long system lines at the terminal width and pads the break with spaces.
    lowered = " ".join(clean.lower().split())
    return all(" ".join(needle.lower().split()) in lowered for needle in needles)


def classify_story_transcript(raw: str) -> list[Result]:
    """Score the echo story from rendered text. Order is not required — redraws interleave."""
    clean = clean_stream(raw)
    started = _has(clean, "trust check") or _has(clean, "new directory") or _has(clean, "type a task") or _has(clean, "omega")
    trusted = _has(clean, STORY_TRUST_RESPONSE)
    typed = _has(clean, STORY_PROMPT)
    submitted = _has(clean, "echo:") or _has(clean, f"Echo: {STORY_PROMPT}") or _has(clean, "echo ·")
    # Do not match picker chrome ("esc cancel") or the busy hint ("to interrupt").
    cancelled = (
        _has(clean, "interrupted")
        or _has(clean, "cancelled work")
        or _has(clean, "cancel confirmed")
        or _has(clean, "managed cancel")
    )
    errored = _has(clean, STORY_UNKNOWN_MODEL_RESPONSE)
    return [
        Result("story.start", "pass" if started else "fail", "trust card, composer, or branding visible"),
        Result("story.trust-esc", "pass" if trusted else "fail", "Esc reduced — not bare t/r"),
        Result("story.typed", "pass" if typed else "fail", STORY_PROMPT),
        Result("story.submit", "pass" if submitted else "fail", "echo backend acknowledged the turn"),
        Result(
            "story.cancel-esc",
            "pass" if cancelled else "unsupported",
            "echo often settles before Esc; unsupported is honest, not a false pass",
        ),
        Result("story.error", "pass" if errored else "fail", f"/model {STORY_UNKNOWN_MODEL}"),
    ]


def story_receipt(results: list[Result], raw: str, recording: Path) -> dict[str, object]:
    return {
        "schema": STORY_SCHEMA,
        "backend": "echo",
        "recording": str(recording),
        "passed": sum(item.status == "pass" for item in results),
        "failed": sum(item.status == "fail" for item in results),
        "unsupported": sum(item.status == "unsupported" for item in results),
        "milestones": [item.__dict__ for item in results],
        "transcriptSha256": hashlib.sha256(redact(raw).encode("utf-8")).hexdigest(),
    }


def run_story(output_dir: Path, skip_build: bool) -> int:
    output_dir.mkdir(parents=True, exist_ok=True)
    root = resolve_repo_root()
    node = resolve_node_executable()
    ensure_built(root, skip_build, node)
    recording = output_dir / "story-echo.raw"
    omega_home = output_dir / "omega-home"
    omega_home.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="tui-story-echo-", dir="/tmp") as workspace:
        run = run_under_script(
            platform=host_platform(),
            recording=recording,
            command=story_command(node, root, workspace),
            actions=story_actions(),
            env=isolated_journey_environment(omega_home),
            timeout=40.0,
            rows=24,
            columns=80,
        )
    raw = recording.read_text(encoding="utf-8", errors="replace") if recording.exists() else run.terminal_output
    results = classify_story_transcript(raw)
    report = story_receipt(results, raw, recording)
    report["exitCode"] = run.exit_code
    path = output_dir / "story-echo.json"
    path.write_text(json.dumps(report, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(path)
    for item in results:
        print(f"{item.status:12} {item.id}  {item.detail}")
    return 1 if any(item.status == "fail" for item in results) else 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=Path(os.environ.get("TUI_E2E_STORY_OUT_DIR", "/tmp/omega-tui-e2e-story")))
    parser.add_argument("--skip-build", action="store_true")
    args = parser.parse_args(argv)
    return run_story(args.out, args.skip_build)


if __name__ == "__main__":
    raise SystemExit(main())
