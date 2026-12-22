"""LangGraph run regressions using the pinned installed bridge fixture.

The selection and original LangGraph fixture drivers are content-addressed by
other suites. Reuse their helpers here without changing those bindings.
"""
import argparse
import asyncio
from contextlib import AsyncExitStack, asynccontextmanager
import hashlib
import importlib.metadata
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

S = None
SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"


class LangGraphRunParity(unittest.TestCase):
    def test_B03_run_closes_iterator_saver_and_store_before_final(self):
        with tempfile.TemporaryDirectory(prefix="lg-parity-close-") as directory:
            asyncio.run(self._assert_run_resources_closed_before_final(directory))

    def test_B03_negative_control_rejects_store_context_exit_without_connection_close(self):
        from omega_bridge.store_ttl import TTLStore

        open_store = TTLStore.from_conn_string

        async def run_with_open_store(directory):
            async with AsyncExitStack() as deferred_cleanup:
                @asynccontextmanager
                async def leave_connection_open(*args, **kwargs):
                    # Let the run's Store context exit but keep the real SQLite connection open.
                    yield await deferred_cleanup.enter_async_context(open_store(*args, **kwargs))

                with patch.object(TTLStore, "from_conn_string", leave_connection_open):
                    await self._assert_run_resources_closed_before_final(directory)

        with tempfile.TemporaryDirectory(prefix="lg-parity-close-control-") as directory, \
                self.assertRaisesRegex(AssertionError, "Store connection is still open at final"):
            asyncio.run(run_with_open_store(directory))

    async def _assert_run_resources_closed_before_final(self, directory):
        from langgraph.graph import END, START, StateGraph
        from langgraph.pregel import Pregel

        closed = set()
        savers, stores, streams = [], [], []
        astream, execution_store, checkpointer = Pregel.astream, S.ADAPTER._execution_store, S.ADAPTER._checkpointer

        class TrackedStream:
            def __init__(self, agent, *args, **kwargs):
                self.iterator = astream(agent, *args, **kwargs)
                streams.append(self)

            def __aiter__(self):
                return self

            async def __anext__(self):
                return await anext(self.iterator)

            async def aclose(self):
                await self.iterator.aclose()
                closed.add("stream")

        @asynccontextmanager
        async def track_store(*args, **kwargs):
            async with execution_store(*args, **kwargs) as store:
                stores.append(store)
                yield store
            closed.add("store")

        @asynccontextmanager
        async def track_saver(*args, **kwargs):
            async with checkpointer(*args, **kwargs) as saver:
                savers.append(saver)
                yield saver
            closed.add("saver")

        builder = StateGraph(S.OracleState)
        builder.add_node("step", lambda state: {"total": 1, "steps": ["selected"]})
        builder.add_edge(START, "step")
        builder.add_edge("step", END)

        async def at_final():
            self.assertEqual((len(streams), len(stores), len(savers)), (1, 1, 1))
            self.assertIsNotNone(stores[0])
            self.assertEqual(closed, {"stream", "store", "saver"})
            with self.assertRaises(ValueError):
                await savers[0].conn.execute("SELECT 1")
            with self.assertRaisesRegex(ValueError, "^no active connection$",
                                        msg="Store connection is still open at final"):
                await stores[0].conn.execute("SELECT 1")

        with patch.object(Pregel, "astream", lambda agent, *a, **kw: TrackedStream(agent, *a, **kw)), \
                patch.object(S.ADAPTER, "_execution_store", track_store), \
                patch.object(S.ADAPTER, "_checkpointer", track_saver):
            state = S.HARNESS.thread_state(directory)
            frames = await S.HARNESS.collect(S.ADAPTER, builder.compile(), S.INPUT, state, on_final=at_final)
            self.assertEqual(S.HARNESS.terminal(frames)["output"], {"total": 3, "steps": ["input", "selected"]})

    def test_B06_plain_turn_ignores_conflicting_request_transcript(self):
        from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
        from langgraph.graph import END, START, StateGraph

        second = {"total": 7, "steps": ["second-input"]}

        async def native(database):
            async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
                builder = StateGraph(S.OracleState)
                builder.add_node("step", lambda state: {"total": 1, "steps": ["selected"]})
                builder.add_edge(START, "step")
                builder.add_edge("step", END)
                graph = builder.compile(checkpointer=saver)
                config = {"configurable": {"thread_id": "stable"}}
                first = await graph.ainvoke(S.INPUT, config, durability="sync")
                return first, await graph.ainvoke(second, config, durability="sync")

        with S.project(graphs={"chosen": "./selected.py:agent"}) as root:
            first_expected, second_expected = asyncio.run(native(root / "oracle.sqlite3"))
            self.assertEqual(second_expected, {"total": 11, "steps": ["input", "selected", "second-input", "selected"]})
            with S.child(root) as child:
                status, frames = S.request(child, "chosen")
                self.assertEqual(status, 200)
                self.assertEqual(S.HARNESS.terminal(frames)["output"], first_expected)
            with S.child(root) as restarted:
                conflict = {"total": -1000, "steps": ["not-the-native-thread"]}
                status, frames = restarted.request("POST", "runs", {
                    "runId": "second", "entryId": "chosen", "threadId": "stable",
                    "input": second, "previous": conflict,
                    "history": [{"role": "assistant", "content": conflict}],
                    "resume": None, "traceparent": "", "contentLane": True,
                })
                self.assertEqual(status, 200)
                self.assertEqual(S.HARNESS.terminal(frames)["output"], second_expected)

    def test_B32_state_graph_refuses_bare_text_before_a_node_runs(self):
        from langgraph.graph import END, START, StateGraph

        calls = []

        def step(state):
            calls.append(state)
            return {"total": 1}

        builder = StateGraph(S.OracleState)
        builder.add_node("step", step)
        builder.add_edge(START, "step")
        builder.add_edge("step", END)
        graph = builder.compile()
        with tempfile.TemporaryDirectory(prefix="lg-parity-input-") as directory:
            state = S.HARNESS.thread_state(directory)
            with self.assertRaisesRegex(TypeError, "native JSON state input"):
                asyncio.run(S.HARNESS.collect(S.ADAPTER, graph, "bare text", state))
            self.assertEqual(calls, [])
            frames = asyncio.run(S.HARNESS.collect(S.ADAPTER, graph, S.INPUT, state))
            self.assertEqual(S.HARNESS.terminal(frames)["output"], {"total": 3, "steps": ["input"]})
            self.assertEqual(len(calls), 1)


def main():
    global S
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    args = parser.parse_args()
    out = Path(args.out).resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    tempfile.tempdir = str(out.parent)
    helper = Path(__file__).with_name("test_langgraph_selection.py")
    # python -I omits this directory; the pinned selection helper imports its sibling _pg_reads.
    sys.path.insert(0, str(helper.parent))
    if hashlib.sha256(helper.read_bytes()).hexdigest() != SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_parity_selection", helper)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    # The selection suite's own preflight pins the interpreter to 3.12.3. This
    # CI fixture uses the built bridge and the locked SDK on Python 3.12.x.
    root = Path(args.bridge_root).resolve(strict=True)
    fixture = Path(args.fixture).resolve(strict=True)
    bindings = {"omega_bridge/registry.py": args.registry_sha256,
                "omega_bridge/bootstrap.py": args.bootstrap_sha256,
                "omega_bridge/adapters/langgraph.py": args.adapter_sha256}
    if any(S.digest(root / name) != digest for name, digest in bindings.items()):
        raise RuntimeError("installed_product_binding_failed")
    harness = fixture / "tests/test_langgraph.py"
    if S.digest(harness) != S.HELPER_SHA256 or S.digest(fixture / "runtime_child.py") != S.CHILD_SHA256:
        raise RuntimeError("existing_harness_binding_failed")
    spec = importlib.util.spec_from_file_location("_parity_harness", harness)
    S.HARNESS = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(S.HARNESS)
    S.HARNESS.source_integrity()
    S.CONTEXT = S.HARNESS.Context(args)
    S.ADAPTER = S.CONTEXT.adapter()  # checks SDK versions and the product import origin
    versions = {name: importlib.metadata.version(name) for name in (*S.PINS, "aiosqlite")}
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(LangGraphRunParity)
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    out.write_text(json.dumps({"installed_sha256": bindings, "installed_versions": versions,
                               "tests_run": result.testsRun, "failures": len(result.failures),
                               "errors": len(result.errors), "skipped": len(result.skipped)}, indent=2) + "\n")
    return int(result.testsRun != 4 or bool(result.skipped) or not result.wasSuccessful())


if __name__ == "__main__":
    raise SystemExit(main())
