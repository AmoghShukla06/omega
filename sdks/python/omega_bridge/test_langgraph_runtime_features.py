"""Send fan-out and node RetryPolicy through the Python bridge, against native LangGraph.

Real pinned SDK, SQLite and child; no model or external network. Each case runs the
same graph source natively (own saver, no adapter/registry) and through the child.
Cache policy and run durability are covered by test_langgraph_cache.py and
test_langgraph_durability_streams.py. Same CLI and installed-product hashes as the
durability suite. Python bridge proof only, not Studio or deployment proof.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import importlib
import importlib.util
import json
import os
from pathlib import Path
import secrets
import sys
import tempfile

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
GRAPHS = {"chosen": "./selected.py:agent"}

FAN_SOURCE = '''from pathlib import Path
from typing import Annotated, TypedDict
import operator
from langgraph.graph import StateGraph, START, END
from langgraph.types import Send, interrupt

LOG = Path(__file__).with_name("log.txt")

class State(TypedDict):
    items: list[int]
    results: Annotated[list[int], operator.add]
    total: int

class Branch(TypedDict):
    item: int

def fan(state):
    return [Send("work", {"item": item}) for item in state["items"]]

def work(state: Branch):
    with LOG.open("a") as handle:
        handle.write("work:%d\\n" % state["item"])
    if state["item"] == 2:
        answer = interrupt({"question": "double 2?"})
        return {"results": [state["item"] * answer]}
    return {"results": [state["item"] * 2]}

def reduce(state):
    return {"total": sum(state["results"])}

builder = StateGraph(State)
builder.add_node("work", work)
builder.add_node("reduce", reduce)
builder.add_conditional_edges(START, fan, ["work"])
builder.add_edge("work", "reduce")
builder.add_edge("reduce", END)
agent = builder.compile()
'''

RETRY_SOURCE = '''from pathlib import Path
from typing import TypedDict
from langgraph.graph import StateGraph, START, END
from langgraph.types import RetryPolicy

LOG = Path(__file__).with_name("log.txt")

class State(TypedDict):
    fail: int
    done: bool

def attempts():
    return len(LOG.read_text().splitlines()) if LOG.exists() else 0

def flaky(state):
    with LOG.open("a") as handle:
        handle.write("attempt\\n")
    if attempts() <= state["fail"]:
        raise ValueError("flaky attempt %d" % attempts())
    return {"done": True}

builder = StateGraph(State)
builder.add_node("flaky", flaky, retry_policy=RetryPolicy(
    max_attempts=3, initial_interval=0.01, jitter=False, retry_on=ValueError))
builder.add_edge(START, "flaky")
builder.add_edge("flaky", END)
agent = builder.compile()
'''


def log_lines(directory):
    path = Path(directory) / "log.txt"
    return path.read_text().splitlines() if path.is_file() else []


def load_native(source, directory):
    """Independent copy of the graph source, imported outside the bridge project."""
    path = Path(directory) / "oracle_graph.py"
    path.write_text(source, encoding="utf-8")
    spec = importlib.util.spec_from_file_location("oracle_graph_" + secrets.token_hex(4), path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.builder


async def native_run(source, directory, payload, resume=None, thread="oracle"):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.types import Command
    builder = load_native(source, directory)
    updates, interrupts, output, error = [], [], None, None
    async with AsyncSqliteSaver.from_conn_string(str(Path(directory) / "oracle.sqlite3")) as saver:
        graph = builder.compile(checkpointer=saver)
        config = {"configurable": {"thread_id": thread}}
        value = payload
        for answer in ([None] if resume is None else [None, resume]):
            if answer is not None:
                value = Command(resume=answer)
            try:
                async for mode, chunk in graph.astream(
                        value, config, stream_mode=["updates", "values"], durability="sync"):
                    if mode == "values":
                        output = chunk
                    elif "__interrupt__" in chunk:
                        interrupts.extend(item.value for item in chunk["__interrupt__"])
                    else:
                        updates.extend(chunk)
            except Exception as exc:  # the native error surface
                error = type(exc).__name__ + ": " + str(exc)
    return {"updates": updates, "interrupts": interrupts, "output": output, "error": error}


def run_body(thread, payload, resume=None):
    return {"runId": "runtime-" + secrets.token_hex(8), "entryId": "chosen", "threadId": thread,
            "input": payload, "previous": None, "history": [], "resume": resume,
            "traceparent": "", "contentLane": True}


def cases():
    class Checks(S.Assertions):
        def post(self, runtime, thread, payload, resume=None):
            status, frames = runtime.request("POST", "runs", run_body(thread, payload, resume))
            self.assertEqual(status, 200)
            for frame in frames:
                S.REGISTRY.validate_frame(frame)
            return frames

    class SendFanOut(Checks):
        PAYLOAD = {"items": [1, 3, 4], "results": [], "total": 0}

        def test_send_map_reduce_updates_and_output_match_native(self):
            with S.project(FAN_SOURCE, GRAPHS) as root, tempfile.TemporaryDirectory() as oracle_dir:
                oracle = asyncio.run(native_run(FAN_SOURCE, oracle_dir, self.PAYLOAD))
                self.assertEqual(oracle["output"]["total"], 16)
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    frames = self.post(runtime, "fan", self.PAYLOAD)
                    final = self.terminal(frames)
                    self.assertEqual(final["output"]["total"], 16)
                    self.assertEqual(sorted(final["output"]["results"]), [2, 6, 8])
                    self.assertEqual(final["output"], oracle["output"])
                    nodes = [f["node"] for f in frames if f["kind"] == "update"]
                    self.assertEqual(sorted(nodes), sorted(oracle["updates"]))
                    self.assertEqual(nodes.count("work"), 3)
                    self.assertEqual(nodes[-1], "reduce")
                self.assertEqual(sorted(log_lines(root)), sorted(log_lines(oracle_dir)))

        def test_interrupt_inside_one_send_branch_resumes_without_rerunning_siblings(self):
            payload = {"items": [1, 2, 3], "results": [], "total": 0}
            with S.project(FAN_SOURCE, GRAPHS) as root, tempfile.TemporaryDirectory() as oracle_dir:
                oracle = asyncio.run(native_run(FAN_SOURCE, oracle_dir, payload, resume=5))
                self.assertEqual(oracle["interrupts"], [{"question": "double 2?"}])
                self.assertEqual(oracle["output"]["total"], 2 + 10 + 6)
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    paused = self.post(runtime, "fan-pause", payload)
                    self.assertEqual(self.terminal(paused, "interrupt"), {
                        "kind": "interrupt", "value": {"question": "double 2?"}})
                    # Siblings completed before the pause: their writes are checkpointed.
                    self.assertEqual([f["node"] for f in paused if f["kind"] == "update"].count("work"), 2)
                    # A child restart between pause and resume must not lose the fan-out.
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    resumed = self.post(runtime, "fan-pause", {}, resume=5)
                    final = self.terminal(resumed)
                    self.assertEqual(final["output"], oracle["output"])
                self.assertEqual(sorted(log_lines(root)), sorted(log_lines(oracle_dir)))

    class NodeRetryPolicy(Checks):
        def test_transient_failures_are_retried_then_succeed_like_native(self):
            payload = {"fail": 2, "done": False}
            with S.project(RETRY_SOURCE, GRAPHS) as root, tempfile.TemporaryDirectory() as oracle_dir:
                oracle = asyncio.run(native_run(RETRY_SOURCE, oracle_dir, payload))
                self.assertEqual(oracle["output"], {"fail": 2, "done": True})
                self.assertEqual(len(log_lines(oracle_dir)), 3)
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    frames = self.post(runtime, "retry-ok", payload)
                    self.assertEqual(self.terminal(frames)["output"], oracle["output"])
                    self.assertEqual([f["node"] for f in frames if f["kind"] == "update"],
                                     oracle["updates"])
                self.assertEqual(len(log_lines(root)), 3)

        def test_exhausted_retries_surface_as_redacted_error_after_max_attempts(self):
            payload = {"fail": 99, "done": False}
            with S.project(RETRY_SOURCE, GRAPHS) as root, tempfile.TemporaryDirectory() as oracle_dir:
                oracle = asyncio.run(native_run(RETRY_SOURCE, oracle_dir, payload))
                self.assertEqual(oracle["error"], "ValueError: flaky attempt 3")
                self.assertEqual(len(log_lines(oracle_dir)), 3)
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    frames = self.post(runtime, "retry-fail", payload)
                    terminal = self.terminal(frames, "error")
                    self.assertEqual([f for f in frames if f["kind"] == "update"], [])
                    # An error outside a model call names its class and secret-masked message;
                    # the failure surfaces only after every attempt ran.
                    self.assertEqual(terminal, {"kind": "error", "message": "Adapter execution failed: ValueError: flaky attempt 3",
                                                "code": "adapter_failed"})
                self.assertEqual(len(log_lines(root)), 3)

    return SendFanOut, NodeRetryPolicy


def main():
    global S
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--suite", choices=("all",), default="all")
    args = parser.parse_args()
    import hashlib
    selection = Path(__file__).with_name("test_langgraph_selection.py")
    if hashlib.sha256(selection.read_bytes()).hexdigest() != SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_runtime_features_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    classes = cases()
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    result, bindings, versions = S.Result(), {}, {}
    with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        try:
            bindings, versions = S.preflight(args)
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-runtime-features-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256,
              "scope": "installed Python child; real SDK; no Studio/deployment claim",
              "all_pass": valid and all(row["status"] == "PASS" for row in result.rows)}
    for row in result.rows:
        print(row["status"] + " " + row["id"], flush=True)
    out = Path(args.out).resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    return 2 if not valid or any(row["status"] == "SETUP_ERROR" for row in result.rows) else 0 if record["all_pass"] else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        print("SETUP_ERROR runtime_features_fixture", flush=True)
        raise SystemExit(2)
